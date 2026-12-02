"""Print one line per classified item: id, vector, family, and the three JEV yes/no answers.

Usage: python3 scripts/lessons/summarise_classified.py CLASSIFIED.json

Every row is validated before anything is printed, so a malformed file prints nothing
and exits nonzero with the offending row named. A partial table is never shown as complete.
"""
import json
import sys

HEADER = "id    vector family          defect reusable detectable sev"
REQUIRED = ("id", "vector", "family", "defect", "reusable", "detectable", "sev")


def render(rows):
    """Return the table lines. Raises ValueError, naming the row, when a field is missing."""
    lines = [HEADER]
    for index, r in enumerate(rows):
        missing = [k for k in REQUIRED if k not in r]
        if missing:
            ident = r.get("id", f"row {index}")
            raise ValueError(f"{ident}: missing field(s) {', '.join(missing)}")
        lines.append("{:<5} {:<6} {:<15} {:<6} {:<8} {:<10} {}".format(
            r["id"], str(r["vector"]), str(r["family"]), str(r["defect"]),
            str(r["reusable"]), str(r["detectable"]), r["sev"]))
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
