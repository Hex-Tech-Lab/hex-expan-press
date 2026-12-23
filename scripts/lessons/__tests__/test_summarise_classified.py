"""Tests for scripts/lessons/summarise_classified.py. Loaded by path; sys.path is not changed.

The row validation is the classifier's own (classify_review_findings.row_problem), loaded by path
here, so the two cannot disagree about what a valid row is.
"""
import contextlib
import importlib.util
import io
import json
import os
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
_SCRIPT = os.path.join(HERE, "..", "summarise_classified.py")
_SPEC = importlib.util.spec_from_file_location("summarise_classified", _SCRIPT)
summ = importlib.util.module_from_spec(_SPEC)
_SPEC.loader.exec_module(summ)

# The real classifier shape: each JEV answer is a probability from 0 to 1 (scripts/jev.py).
ROW = {"id": "G1", "vector": "V3", "family": "security", "classifier": "JEV",
       "defect": 0.93, "reusable": 0.12, "detectable": 0.8, "sev": "P1"}
UNCHECKED = dict(ROW, classifier="UNCHECKED", vector=None, family=None,
                 defect=None, reusable=None, detectable=None, error="RuntimeError: provider down")


def _write_atomic_text(path, text):
    """Write a fixture by temp file and os.replace, so a partial file never sits at the path."""
    import tempfile
    fd, tmp = tempfile.mkstemp(dir=os.path.dirname(path), prefix=os.path.basename(path) + ".", suffix=".tmp")
    with os.fdopen(fd, "w", encoding="utf-8") as fh:
        fh.write(text)
    os.replace(tmp, path)


class RenderTests(unittest.TestCase):
    def test_renders_header_and_one_line_per_row(self):
        lines = summ.render([ROW])
        self.assertEqual(len(lines), 2)
        self.assertTrue(lines[1].startswith("G1"))

    def test_missing_field_raises_and_names_the_row(self):
        bad = {k: v for k, v in ROW.items() if k != "vector"}
        with self.assertRaises(ValueError) as ctx:
            summ.render([ROW, bad])
        self.assertIn("missing field(s) vector", str(ctx.exception))

    def test_probability_is_shown_to_two_places_so_columns_stay_aligned(self):
        lines = summ.render([dict(ROW, defect=0.9312345678)])
        self.assertIn("0.93", lines[1])
        self.assertNotIn("0.9312345678", lines[1])

    def test_whole_number_probabilities_also_show_two_places(self):
        line = summ.render([dict(ROW, defect=1, reusable=0)])[1]
        self.assertIn("1.00", line)
        self.assertIn("0.00", line)

    def test_an_id_or_sev_that_would_break_the_line_is_refused(self):
        for key in ("id", "sev"):
            for value in ("a\nG2 V1", "a\u2028b", "a\x1b[2K"):
                with self.subTest(key=key, value=value), self.assertRaisesRegex(ValueError, f"row 0: {key}"):
                    summ.render([dict(ROW, **{key: value})])

    def test_a_null_row_is_a_named_value_error_not_a_type_error(self):
        with self.assertRaises(ValueError) as ctx:
            summ.render([ROW, None])
        self.assertIn("row 1", str(ctx.exception))

    def test_a_null_id_is_a_named_value_error_not_a_type_error(self):
        with self.assertRaises(ValueError) as ctx:
            summ.render([dict(ROW, id=None)])
        self.assertIn("id must be a string", str(ctx.exception))

    def test_top_level_value_that_is_not_a_list_is_refused(self):
        with self.assertRaises(ValueError) as ctx:
            summ.render({"G1": ROW})
        self.assertIn("must be a list", str(ctx.exception))

    def test_unknown_vector_is_refused_naming_the_row_and_value(self):
        with self.assertRaises(ValueError) as ctx:
            summ.render([dict(ROW, vector="V99")])
        self.assertIn("G1", str(ctx.exception))
        self.assertIn("V99", str(ctx.exception))

    def test_unknown_family_is_refused_naming_the_row_and_value(self):
        with self.assertRaises(ValueError) as ctx:
            summ.render([dict(ROW, family="bogus")])
        self.assertIn("bogus", str(ctx.exception))

    def test_non_probability_answer_is_refused_naming_the_field(self):
        with self.assertRaises(ValueError) as ctx:
            summ.render([dict(ROW, defect="yes")])
        self.assertIn("defect", str(ctx.exception))

    def test_unchecked_row_with_null_answers_prints_clearly_as_unchecked(self):
        lines = summ.render([UNCHECKED])
        self.assertIn("UNCHECKED", lines[1])
        self.assertNotIn("None", lines[1])

    def test_unchecked_row_that_carries_an_answer_is_refused(self):
        with self.assertRaises(ValueError) as ctx:
            summ.render([dict(UNCHECKED, defect=0.9)])
        self.assertIn("UNCHECKED row carries answer(s) defect", str(ctx.exception))


class MainTests(unittest.TestCase):
    def _run(self, rows):
        with tempfile.TemporaryDirectory() as d:
            path = os.path.join(d, "classified.json")
            _write_atomic_text(path, json.dumps(rows))
            out, err = io.StringIO(), io.StringIO()
            with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
                code = summ.main(["summarise_classified.py", path])
            return code, out.getvalue(), err.getvalue()

    def test_valid_file_prints_table_and_exits_zero(self):
        code, out, _ = self._run([ROW, UNCHECKED])
        self.assertEqual(code, 0)
        self.assertIn("G1", out)
        self.assertIn("UNCHECKED", out)

    def test_malformed_file_prints_nothing_to_stdout_and_exits_nonzero(self):
        bad = {k: v for k, v in ROW.items() if k != "sev"}
        code, out, err = self._run([ROW, bad])
        self.assertEqual(code, 1)
        self.assertEqual(out, "")
        self.assertIn("missing field(s) sev", err)

    def test_top_level_dict_exits_1_and_prints_nothing_to_stdout(self):
        code, out, err = self._run({"G1": ROW})
        self.assertEqual(code, 1)
        self.assertEqual(out, "")
        self.assertIn("must be a list", err)

    def test_unknown_vector_exits_1_and_prints_nothing_to_stdout(self):
        code, out, err = self._run([ROW, dict(ROW, id="G2", vector="V99")])
        self.assertEqual(code, 1)
        self.assertEqual(out, "")
        self.assertIn("V99", err)

    def test_malformed_json_and_a_missing_file_exit_1_without_a_traceback(self):
        with tempfile.TemporaryDirectory() as d:
            path = os.path.join(d, "bad.json")
            _write_atomic_text(path, "{not json")
            for target in (path, os.path.join(d, "absent.json")):
                err = io.StringIO()
                with self.subTest(target=target), contextlib.redirect_stderr(err):
                    self.assertEqual(summ.main(["x", target]), 1)
                self.assertTrue(err.getvalue().startswith("summarise_classified: "))

    def test_bad_usage_exits_two(self):
        err = io.StringIO()
        with contextlib.redirect_stderr(err):
            self.assertEqual(summ.main(["summarise_classified.py"]), 2)


if __name__ == "__main__":
    unittest.main()
