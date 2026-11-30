"""Unit tests for scripts/lessons/classify_review_findings.py.

The JEV client is replaced by a fake decide(), so these tests make no network call.
A partial or missing answer must be recorded as UNCHECKED, never as a classified row.
"""
import json
import os
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.abspath(os.path.join(HERE, "..")))

import classify_review_findings as crf  # noqa: E402

ITEM = {"id": "X1", "pr": 167, "sev": "P1", "location": "a.ts:1",
        "finding": "f", "root_cause": "r", "remedy": "m"}

FULL = {
    "vector": {"choice": "V11"},
    "family": {"choice": "data_integrity"},
    "defect": {"noul": True},
    "reusable": {"noul": False},
    "detectable": {"noul": True},
}


class ClassifyTests(unittest.TestCase):
    def test_full_answers_are_recorded_as_jev(self):
        rows = crf.classify([ITEM], lambda state, qs, timeout: FULL)
        self.assertEqual(rows[0]["classifier"], "JEV")
        self.assertEqual(rows[0]["vector"], "V11")
        self.assertEqual(rows[0]["defect"], True)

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


if __name__ == "__main__":
    unittest.main()
