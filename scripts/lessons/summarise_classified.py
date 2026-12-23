"""Print one line per classified item: id, vector, family, the three JEV yes/no answers, and the status.

Usage: python3 scripts/lessons/summarise_classified.py CLASSIFIED.json

Every row is validated before anything is printed, so a bad row prints nothing and exits
nonzero with that row named. A missing file or malformed JSON exits nonzero with the reason. A partial table is never shown as complete.
The validation is the classifier's own (classify_review_findings.row_problem), loaded by path,
so the two scripts agree on what a valid answer is. The table also needs a one-line id and sev. An UNCHECKED row (a failed or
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
    """A null prints as a dash, so an UNCHECKED row is never shown with the word None in its columns."""
    return "-" if value is None else str(value)


def _prob(value):
    """A probability to two places, whole numbers included; a null answer prints as a dash."""
    return "-" if value is None else f"{value:.2f}"


def render(rows):
    """Return the table lines. Raises ValueError, naming the row, for a top-level value that is not
    a list, a row that is not an object, a missing field, an id or sev that is not one
    line of printable text (sev may be null), or a row the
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
        for key in ("id", "sev"):
            value = r[key]
            if value is not None and not (isinstance(value, str) and value.isprintable()):
                raise ValueError(f"row {index}: {key} must be one line of printable text")
        problem = _crf.row_problem(r)
        if problem is not None:
            raise ValueError(f"{r['id']}: {problem}")
        lines.append("{:<5} {:<6} {:<15} {:<6} {:<8} {:<10} {:<4} {}".format(
            r["id"], _cell(r["vector"]), _cell(r["family"]), _prob(r["defect"]),
            _prob(r["reusable"]), _prob(r["detectable"]), _cell(r["sev"]), r["classifier"]))
    return lines


def main(argv):
    if len(argv) != 2:
        print("usage: summarise_classified.py CLASSIFIED.json", file=sys.stderr)
        return 2
    try:
        with open(argv[1], encoding="utf-8") as fh:
            rows = json.load(fh)
        lines = render(rows)
    except (OSError, ValueError) as exc:  # ValueError covers malformed JSON and bad encoding
        print(f"summarise_classified: {exc}", file=sys.stderr)
        return 1
    print("\n".join(lines))
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
