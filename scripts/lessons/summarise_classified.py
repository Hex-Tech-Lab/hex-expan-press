"""Print one line per classified item: id, vector, family, the three JEV yes/no answers, and the status.

Usage: python3 scripts/lessons/summarise_classified.py CLASSIFIED.json

Every row is validated before anything is printed, so a malformed file prints nothing
and exits nonzero with the offending row named. A partial table is never shown as complete.
The validation is the classifier's own (classify_review_findings.row_problem), loaded by path,
so the two scripts cannot disagree about what a valid row is. An UNCHECKED row (a failed or
invalid JEV answer, recorded with null answers) is valid output and prints as UNCHECKED.
"""
import importlib.util
import json
import os
import sys

_HERE = os.path.dirname(os.path.abspath(__file__))
_CLASSIFIER = os.path.join(_HERE, "classify_review_findings.py")
_SPEC = importlib.util.spec_from_file_location("classify_review_findings", _CLASSIFIER)
_crf = importlib.util.module_from_spec(_SPEC)
_SPEC.loader.exec_module(_crf)

HEADER = "id    vector family          defect reusable detectable sev   status"
REQUIRED = ("id", "vector", "family", "defect", "reusable", "detectable", "sev", "classifier")


def _cell(value):
    """Probabilities print to two places; a null answer prints as a dash, so an UNCHECKED row is
    never shown with the word None in its columns. The stored value is not changed."""
    if value is None:
        return "-"
    if isinstance(value, float):
        return f"{value:.2f}"
    return str(value)


def render(rows):
    """Return the table lines. Raises ValueError, naming the row, for a top-level value that is not
    a list, a row that is not an object, a missing field, an id that is not a string, or a row the
    classifier's validation refuses (unknown vector or family, non-probability answer, bad UNCHECKED row)."""
    if not isinstance(rows, list):
        raise ValueError(f"the top-level value must be a list of rows, got {type(rows).__name__}")
    lines = [HEADER]
    for index, r in enumerate(rows):
        if not isinstance(r, dict):
            raise ValueError(f"row {index}: not an object")
        missing = [k for k in REQUIRED if k not in r]
        if missing:
            ident = r.get("id", f"row {index}")
            raise ValueError(f"{ident}: missing field(s) {', '.join(missing)}")
        if not isinstance(r["id"], str):
            raise ValueError(f"row {index}: id must be a string")
        problem = _crf.row_problem(r)
        if problem is not None:
            raise ValueError(f"{r['id']}: {problem}")
        lines.append("{:<5} {:<6} {:<15} {:<6} {:<8} {:<10} {:<4} {}".format(
            r["id"], _cell(r["vector"]), _cell(r["family"]), _cell(r["defect"]),
            _cell(r["reusable"]), _cell(r["detectable"]), _cell(r["sev"]), r["classifier"]))
    return lines


def main(argv):
    if len(argv) != 2:
        print("usage: summarise_classified.py CLASSIFIED.json", file=sys.stderr)
        return 2
    with open(argv[1], encoding="utf-8") as fh:
        rows = json.load(fh)
    try:
        lines = render(rows)
    except ValueError as exc:
        print(f"summarise_classified: {exc}", file=sys.stderr)
        return 1
    print("\n".join(lines))
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
