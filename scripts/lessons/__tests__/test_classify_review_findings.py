"""Unit tests for scripts/lessons/classify_review_findings.py.

The JEV client is replaced by a fake decide(), so these tests make no network call.
A partial or missing answer must be recorded as UNCHECKED, never as a classified row.
main() is run as a real subprocess against a fake jev.py, so its exit code is tested as shipped.
"""
import importlib.util
import json
import os
import subprocess
import sys
import tempfile
import unittest

# Load the script by path. No import follows executable code, and sys.path is not changed,
# so the module import needs no inline suppression (CI runs ruff with --ignore-noqa).
HERE = os.path.dirname(os.path.abspath(__file__))
_SCRIPT = os.path.join(HERE, "..", "classify_review_findings.py")
_SPEC = importlib.util.spec_from_file_location("classify_review_findings", _SCRIPT)
crf = importlib.util.module_from_spec(_SPEC)
_SPEC.loader.exec_module(crf)

ITEM = {"id": "X1", "pr": 167, "sev": "P1", "location": "a.ts:1",
        "finding": "f", "root_cause": "r", "remedy": "m"}

# The real jev.decide() shape: each noul answer is a probability from 0 to 1 (scripts/jev.py).
FULL = {
    "vector": {"choice": "V11"},
    "family": {"choice": "data_integrity"},
    "defect": {"noul": 0.93},
    "reusable": {"noul": 0.12},
    "detectable": {"noul": 0.8},
}

# Test double for scripts/jev.py. It answers with the real shape, or raises when FAKE_JEV_MODE is "fail".
FAKE_JEV = """import os


def decide(state, questions, timeout=5.0):
    log = os.environ.get("FAKE_JEV_LOG")
    if log:
        with open(log, "a", encoding="utf-8") as fh:
            fh.write(repr(state.get("id")) + "\\n")
    if os.environ.get("FAKE_JEV_MODE") == "fail":
        raise RuntimeError("provider down")
    return {"vector": {"choice": "V11"}, "family": {"choice": "data_integrity"},
            "defect": {"noul": 0.9}, "reusable": {"noul": 0.1}, "detectable": {"noul": 0.8}}
"""


def _write_atomic_text(path, text):
    """Write a fixture by temp file and os.replace, so a partial file never sits at the path."""
    fd, tmp = tempfile.mkstemp(dir=os.path.dirname(path), prefix=os.path.basename(path) + ".", suffix=".tmp")
    with os.fdopen(fd, "w", encoding="utf-8") as fh:
        fh.write(text)
    os.replace(tmp, path)


class ClassifyTests(unittest.TestCase):
    def test_full_answers_are_recorded_as_jev(self):
        rows = crf.classify([ITEM], lambda state, qs, timeout: FULL)
        self.assertEqual(rows[0]["classifier"], "JEV")
        self.assertEqual(rows[0]["vector"], "V11")
        self.assertEqual(rows[0]["defect"], 0.93)
        self.assertEqual(rows[0]["reusable"], 0.12)
        self.assertEqual(rows[0]["detectable"], 0.8)

    def test_probability_edges_zero_and_one_are_accepted(self):
        edge = dict(FULL, defect={"noul": 0.0}, reusable={"noul": 1.0})
        rows = crf.classify([ITEM], lambda state, qs, timeout: edge)
        self.assertEqual(rows[0]["classifier"], "JEV")
        self.assertEqual(rows[0]["defect"], 0.0)
        self.assertEqual(rows[0]["reusable"], 1.0)

    def test_non_probability_noul_values_are_unchecked(self):
        # Booleans are ints in Python, so True would pass a naive number check; NaN and infinity are
        # numbers too. Strings, out-of-range numbers and None are not answers.
        bad_values = [True, False, "yes", None, float("nan"), float("inf"), -0.1, 1.5, 10 ** 400]
        for bad in bad_values:
            with self.subTest(value=bad):
                rows = crf.classify([ITEM], lambda state, qs, timeout, b=bad: dict(FULL, defect={"noul": b}))
                self.assertEqual(rows[0]["classifier"], "UNCHECKED")
                self.assertIsNone(rows[0]["defect"])

    def test_no_answer_is_unchecked(self):
        rows = crf.classify([ITEM], lambda state, qs, timeout: None)
        self.assertEqual(rows[0]["classifier"], "UNCHECKED")
        self.assertIsNone(rows[0]["vector"])

    def test_partial_answer_is_unchecked_not_jev(self):
        # Missing "detectable": the row must not look classified.
        partial = {k: v for k, v in FULL.items() if k != "detectable"}
        rows = crf.classify([ITEM], lambda state, qs, timeout: partial)
        self.assertEqual(rows[0]["classifier"], "UNCHECKED")
        self.assertIsNone(rows[0]["detectable"])

    def test_a_null_choice_is_unchecked(self):
        bad = dict(FULL, vector={"choice": None})
        rows = crf.classify([ITEM], lambda state, qs, timeout: bad)
        self.assertEqual(rows[0]["classifier"], "UNCHECKED")

    def test_unknown_vector_is_unchecked(self):
        bad = dict(FULL, vector={"choice": "V99"})
        rows = crf.classify([ITEM], lambda state, qs, timeout: bad)
        self.assertEqual(rows[0]["classifier"], "UNCHECKED")

    def test_unknown_family_is_unchecked(self):
        bad = dict(FULL, family={"choice": "bogus"})
        rows = crf.classify([ITEM], lambda state, qs, timeout: bad)
        self.assertEqual(rows[0]["classifier"], "UNCHECKED")

    def test_list_or_dict_answer_for_vector_or_family_is_unchecked_and_the_batch_continues(self):
        # A list or dict is unhashable. It must be recorded as UNCHECKED, not raise out of classify().
        answers = iter([dict(FULL, vector={"choice": ["V1"]}),
                        dict(FULL, family={"choice": {"x": 1}}),
                        FULL])
        items = [ITEM, dict(ITEM, id="X2"), dict(ITEM, id="X3")]
        rows = crf.classify(items, lambda state, qs, timeout: next(answers))
        self.assertEqual([r["classifier"] for r in rows], ["UNCHECKED", "UNCHECKED", "JEV"])
        self.assertIsNone(rows[0]["vector"])
        self.assertIsNone(rows[1]["family"])

    def test_raised_jev_error_is_unchecked_and_the_batch_continues(self):
        calls = []

        def flaky(state, qs, timeout):
            calls.append(state["id"])
            if state["id"] == "X1":
                raise RuntimeError("provider timeout")
            return FULL

        items = [ITEM, dict(ITEM, id="X2")]
        rows = crf.classify(items, flaky)
        self.assertEqual(calls, ["X1", "X2"])
        self.assertEqual(rows[0]["classifier"], "UNCHECKED")
        self.assertIn("provider timeout", rows[0]["error"])
        self.assertEqual(rows[1]["classifier"], "JEV")

    def test_questions_cover_every_field_the_rows_read(self):
        self.assertEqual(set(crf.questions()), {"vector", "family", "defect", "reusable", "detectable"})


class WriteAtomicTests(unittest.TestCase):
    def test_writes_json_and_leaves_no_tmp_file(self):
        with tempfile.TemporaryDirectory() as d:
            out = os.path.join(d, "out.json")
            crf.write_atomic(out, [{"id": "X1"}])
            with open(out, encoding="utf-8") as fh:
                self.assertEqual(json.load(fh), [{"id": "X1"}])
            self.assertFalse(os.path.exists(out + ".tmp"))

    def test_does_not_touch_another_runs_fixed_staging_name(self):
        # A fixed "<out>.tmp" name is shared by concurrent runs. Another run's file there must survive.
        with tempfile.TemporaryDirectory() as d:
            out = os.path.join(d, "out.json")
            other = out + ".tmp"
            _write_atomic_text(other, "other run")
            crf.write_atomic(out, [{"id": "X1"}])
            with open(other, encoding="utf-8") as fh:
                self.assertEqual(fh.read(), "other run")

    def test_failed_write_leaves_the_old_file_intact_and_no_staging_file(self):
        # object() is not JSON serialisable, so json.dump fails part-way through the staging file.
        with tempfile.TemporaryDirectory() as d:
            out = os.path.join(d, "out.json")
            crf.write_atomic(out, [{"id": "OLD"}])
            with self.assertRaises(TypeError):
                crf.write_atomic(out, [{"id": "X1", "bad": object()}])
            with open(out, encoding="utf-8") as fh:
                self.assertEqual(json.load(fh), [{"id": "OLD"}])
            self.assertEqual(sorted(os.listdir(d)), ["out.json"])


class MainTests(unittest.TestCase):
    """main() run as a subprocess, against a fake jev.py in a temporary directory."""

    def _run_main(self, mode, rows, jev_log=None):
        with tempfile.TemporaryDirectory() as d:
            jev_dir = os.path.join(d, "jevdir")
            os.mkdir(jev_dir)
            _write_atomic_text(os.path.join(jev_dir, "jev.py"), FAKE_JEV)
            inp = os.path.join(d, "in.json")
            out = os.path.join(d, "out.json")
            crf.write_atomic(inp, rows)
            env = dict(os.environ, FAKE_JEV_MODE=mode)
            if jev_log is not None:
                env["FAKE_JEV_LOG"] = jev_log
            proc = subprocess.run(
                [sys.executable, _SCRIPT, inp, out, "--jev-dir", jev_dir],
                capture_output=True, text=True, env=env, timeout=60,
            )
            written = None
            if os.path.exists(out):
                with open(out, encoding="utf-8") as fh:
                    written = json.load(fh)
            return proc, written

    def test_exit_code_is_1_and_output_is_written_when_a_row_is_unchecked(self):
        proc, written = self._run_main("fail", [ITEM])
        self.assertEqual(proc.returncode, 1, proc.stderr)
        self.assertEqual(written[0]["classifier"], "UNCHECKED")
        self.assertIn("UNCHECKED 1", proc.stdout)

    def test_input_that_is_not_a_list_of_objects_is_refused_and_writes_nothing(self):
        for bad in ({}, {"id": "X1"}, None, [None], ["text"]):
            with self.subTest(value=bad):
                proc, written = self._run_main("ok", bad)
                self.assertEqual(proc.returncode, 2, proc.stderr)
                self.assertNotIn("Traceback", proc.stderr)
                self.assertIsNone(written)

    def test_malformed_json_and_a_missing_file_exit_2_without_a_traceback(self):
        with tempfile.TemporaryDirectory() as d:
            _write_atomic_text(os.path.join(d, "jev.py"), FAKE_JEV)
            bad, out = os.path.join(d, "bad.json"), os.path.join(d, "out.json")
            _write_atomic_text(bad, "{not json")
            for target in (bad, os.path.join(d, "absent.json")):
                with self.subTest(target=target):
                    proc = subprocess.run([sys.executable, _SCRIPT, target, out, "--jev-dir", d],
                                          capture_output=True, text=True, timeout=60)
                    self.assertEqual(proc.returncode, 2, proc.stderr)
                    self.assertTrue(proc.stderr.startswith("classify_review_findings: "), proc.stderr)
                    self.assertFalse(os.path.exists(out))

    def test_exit_code_is_0_when_every_row_is_jev(self):
        proc, written = self._run_main("ok", [ITEM])
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertEqual(written[0]["classifier"], "JEV")
        self.assertIn("UNCHECKED 0", proc.stdout)

    def test_null_sev_is_accepted_matching_summariser(self):
        proc, written = self._run_main("ok", [dict(ITEM, sev=None)])
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertEqual(written[0]["classifier"], "JEV")
        self.assertIsNone(written[0]["sev"])

    def test_invalid_id_or_sev_is_refused_before_jev_calls(self):
        bad_rows = [
            ("int_id", dict(ITEM, id=1)),
            ("null_id", dict(ITEM, id=None)),
            ("missing_id", {k: v for k, v in ITEM.items() if k != "id"}),
            ("missing_sev", {k: v for k, v in ITEM.items() if k != "sev"}),
            ("int_sev", dict(ITEM, sev=1)),
            ("newline_id", dict(ITEM, id="X1\nX2")),
        ]
        for label, bad in bad_rows:
            with self.subTest(case=label), tempfile.TemporaryDirectory() as d:
                jev_log = os.path.join(d, "jev.log")
                proc, written = self._run_main("ok", [bad], jev_log=jev_log)
                self.assertEqual(proc.returncode, 2, proc.stderr)
                self.assertNotIn("Traceback", proc.stderr)
                self.assertIsNone(written)
                self.assertFalse(os.path.exists(jev_log), "decide() must not be called for invalid rows")

    def test_shared_id_sev_check_matches_summariser_messages(self):
        self.assertIn("id must be a string", crf.id_sev_problem(dict(ITEM, id=None), 0))
        self.assertIn("id must be a string", crf.id_sev_problem(dict(ITEM, id=1), 0))
        for blank in ("", "   "):
            self.assertIn("row 0: id must be one line", crf.input_problem([dict(ITEM, id=blank)]))
        self.assertIn("row 0: sev", crf.id_sev_problem(dict(ITEM, sev=1), 0))
        self.assertIsNone(crf.id_sev_problem(dict(ITEM, sev=None), 0))


if __name__ == "__main__":
    unittest.main()
