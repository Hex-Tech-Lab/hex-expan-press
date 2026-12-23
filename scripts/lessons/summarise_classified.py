"""Print one line per classified item: id, vector, family, and the three JEV yes/no answers.

Usage: python3 scripts/lessons/summarise_classified.py CLASSIFIED.json

Every row is validated before anything is printed, so a malformed file prints nothing
and exits nonzero with the offending row named. A partial table is never shown as complete.
"""
import json
import sys

HEADER = "id    vector family          defect reusable detectable sev"
REQUIRED = ("id", "vector", "family", "defect", "reusable", "detectable", "sev")


def _cell(value):
    """Probabilities print to two places so the columns stay aligned. The stored value is not changed."""
    if isinstance(value, float):
        return f"{value:.2f}"
    return str(value)


def render(rows):
    """Return the table lines. Raises ValueError, naming the row, for a row that is not an object,
    a row with a missing field, or an id that is not a string. Never a bare TypeError."""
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
        lines.append("{:<5} {:<6} {:<15} {:<6} {:<8} {:<10} {}".format(
            r["id"], _cell(r["vector"]), _cell(r["family"]), _cell(r["defect"]),
            _cell(r["reusable"]), _cell(r["detectable"]), _cell(r["sev"])))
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
