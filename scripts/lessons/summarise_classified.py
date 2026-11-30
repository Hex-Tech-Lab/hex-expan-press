"""Print one line per classified item: id, vector, family, and the three JEV yes/no answers."""
import json
import sys

rows = json.load(open(sys.argv[1], encoding="utf-8"))
print("id    vector family          defect reusable detectable sev")
for r in rows:
    print("{:<5} {:<6} {:<15} {:<6} {:<8} {:<10} {}".format(
        r["id"], str(r["vector"]), str(r["family"]), str(r["defect"]),
        str(r["reusable"]), str(r["detectable"]), r["sev"]))
