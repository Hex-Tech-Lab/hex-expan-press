"""Tests for scripts/lessons/summarise_classified.py. Loaded by path; no sys.path change."""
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
ROW = {"id": "G1", "vector": "V3", "family": "security", "defect": 0.93,
       "reusable": 0.12, "detectable": 0.8, "sev": "P1"}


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

    def test_a_null_row_is_a_named_value_error_not_a_type_error(self):
        with self.assertRaises(ValueError) as ctx:
            summ.render([ROW, None])
        self.assertIn("row 1", str(ctx.exception))

    def test_a_null_id_is_a_named_value_error_not_a_type_error(self):
        with self.assertRaises(ValueError) as ctx:
            summ.render([dict(ROW, id=None)])
        self.assertIn("id must be a string", str(ctx.exception))


class MainTests(unittest.TestCase):
    def _run(self, rows):
        with tempfile.TemporaryDirectory() as d:
            path = os.path.join(d, "classified.json")
            with open(path, "w", encoding="utf-8") as fh:
                json.dump(rows, fh)
            out, err = io.StringIO(), io.StringIO()
            with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
                code = summ.main(["summarise_classified.py", path])
            return code, out.getvalue(), err.getvalue()

    def test_valid_file_prints_table_and_exits_zero(self):
        code, out, _ = self._run([ROW])
        self.assertEqual(code, 0)
        self.assertIn("G1", out)

    def test_malformed_file_prints_nothing_to_stdout_and_exits_nonzero(self):
        bad = {k: v for k, v in ROW.items() if k != "sev"}
        code, out, err = self._run([ROW, bad])
        self.assertEqual(code, 1)
        self.assertEqual(out, "")
        self.assertIn("missing field(s) sev", err)

    def test_bad_usage_exits_two(self):
        err = io.StringIO()
        with contextlib.redirect_stderr(err):
            self.assertEqual(summ.main(["summarise_classified.py"]), 2)


if __name__ == "__main__":
    unittest.main()
