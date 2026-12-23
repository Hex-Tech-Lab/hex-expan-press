"""Unit tests for scripts/lessons/classify_review_findings.py.

The JEV client is replaced by a fake decide(), so these tests make no network call.
A partial or missing answer must be recorded as UNCHECKED, never as a classified row.
"""
import importlib.util
import json
import os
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
        bad_values = [True, False, "yes", None, float("nan"), float("inf"), -0.1, 1.5]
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
            with open(other, "w", encoding="utf-8") as fh:
                fh.write("other run")
            crf.write_atomic(out, [{"id": "X1"}])
            with open(other, encoding="utf-8") as fh:
                self.assertEqual(fh.read(), "other run")


if __name__ == "__main__":
    unittest.main()
