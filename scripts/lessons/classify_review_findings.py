"""Classify bot or reviewer findings with JEV (scripts/jev.py), one call per finding.

Usage:
    python3 scripts/lessons/classify_review_findings.py INPUT.json OUTPUT.json --jev-dir DIR

INPUT is a JSON list of {id, pr, sev, location, finding, root_cause, remedy}.
OUTPUT adds {vector, family, defect, reusable, detectable, classifier} to each item.
defect, reusable and detectable are the JEV probabilities for "yes" (numbers from 0 to 1), stored as
given. No yes/no decision is taken here, so no threshold is applied.
A failed JEV call is recorded as classifier "UNCHECKED" with null answers. It is never
recorded as a pass. --jev-dir points at the directory holding jev.py, so its .env lookup
finds the key in that checkout without printing it.
"""
import argparse
import json
import os
import sys
import tempfile

VECTORS = {
    "V1": "documentation, ledger or count drift",
    "V2": "pattern matcher, regex, or guard bypass",
    "V3": "silent success or fail-open fallback",
    "V4": "unvalidated model, external, or input data",
    "V5": "secret, token, PII or signed-URL leakage",
    "V6": "shared-state UI or layout regression",
    "V7": "configuration or registry key gap",
    "V8": "unbounded wait or missing timeout",
    "V9": "shell, installer, or quoting defect",
    "V10": "dead, unused, or vacuous code or test",
    "V11": "buyer data retention, erasure, or PII lifecycle without a policy",
    "V12": "partial or mis-ordered multi-step write (orphan rows, no atomicity)",
    "V13": "duplicate or conflicting error reports (alert noise)",
    "V14": "change control: CI trigger, rollout order, or migration sequencing",
    "V15": "money compared or added across currencies, or a full and a partial refund confused",
    "V16": "consent or identity proof that does not belong to the one person it is used for",
    "V17": "a path (early return, duplicate, switched-off rail) that skips a check the normal path has",
    "V18": "test that leans on leaked state or on a fake that hides the real behaviour",
    "none": "none of the above",
}
FAMILIES = {
    "tests_quality": "tests, assertions, coverage",
    "reliability": "retries, timeouts, partial failure, observability",
    "security": "secrets, auth, injection, SSRF, fail-open trust",
    "process_ops": "runbooks, ledgers, CI workflow, rollout procedure",
    "money_path": "payments, refunds, sales, download entitlement",
    "ui_audio": "interface, layout, audio",
    "data_integrity": "invariants between stored values, schema, replay",
    "one_off": "specific to one change, not a pattern",
}


def questions():
    return {
        "vector": {
            "type": "choice",
            "instructions": "Which defect vector best describes this review finding? Choose the single best fit.",
            "criteria": VECTORS,
        },
        "family": {
            "type": "choice",
            "instructions": "Which QA family does this finding belong to?",
            "criteria": FAMILIES,
        },
        "defect": {
            "type": "noul",
            "instructions": "Does the finding describe a defect that could change production behaviour (not style, not process)?",
            "criteria": {"true": "It describes wrong behaviour, a missing guard, or a data risk",
                         "false": "It is a style note, a process note, or a verification task"},
        },
        "reusable": {
            "type": "noul",
            "instructions": "Would this lesson apply to code outside the PR it came from?",
            "criteria": {"true": "The pattern can recur in other modules or projects",
                         "false": "It is specific to one change"},
        },
        "detectable": {
            "type": "noul",
            "instructions": "Could a syntactic pattern in source text detect this class of defect?",
            "criteria": {"true": "A regex or AST check over the source could flag it",
                         "false": "It needs runtime behaviour, data, or intent to judge"},
        },
    }


def _field(answers, question, key):
    """Return answers[question][key], or None when the answer or the field is missing."""
    if not isinstance(answers, dict):
        return None
    block = answers.get(question)
    if not isinstance(block, dict):
        return None
    return block.get(key)


UNCHECKED_FIELDS = {"vector": None, "family": None, "defect": None, "reusable": None, "detectable": None}


def is_probability(value):
    """True for a real number from 0 to 1 inclusive. Booleans (ints in Python), strings, None,
    NaN and infinity are not answers."""
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return False
    return 0 <= value <= 1  # false for NaN and infinity, and safe for an integer too large for a float


def is_known_vector(value):
    """True only for a string that is a declared defect vector. A list or dict is never a key lookup."""
    return isinstance(value, str) and value in VECTORS


def is_known_family(value):
    """True only for a string that is a declared QA family."""
    return isinstance(value, str) and value in FAMILIES


def row_problem(row):
    """Why a classifier output row is not valid, or None when it is valid.

    Shared with summarise_classified.py, so the two scripts agree on what a valid answer is.
    An UNCHECKED row must carry null answers (it is legitimate output). A JEV row needs a declared
    vector and family and a probability for each yes/no answer.
    """
    status = row.get("classifier")
    if status == "UNCHECKED":
        present = [k for k in UNCHECKED_FIELDS if row.get(k) is not None]
        return f"UNCHECKED row carries answer(s) {', '.join(present)}" if present else None
    if status != "JEV":
        return f"classifier is {status!r}, not JEV or UNCHECKED"
    if not is_known_vector(row.get("vector")):
        return f"unknown vector {row.get('vector')!r}"
    if not is_known_family(row.get("family")):
        return f"unknown family {row.get('family')!r}"
    for key in ("defect", "reusable", "detectable"):
        if not is_probability(row.get(key)):
            return f"{key} is not a probability from 0 to 1: {row.get(key)!r}"
    return None


def _valid(fields):
    """True only when every field holds a declared value: a known vector or family, and a probability for each noul answer."""
    if not is_known_vector(fields["vector"]) or not is_known_family(fields["family"]):
        return False
    return all(is_probability(fields[k]) for k in ("defect", "reusable", "detectable"))


def classify(items, decide):
    out = []
    for item in items:
        state = {k: item.get(k) for k in ("id", "pr", "sev", "location", "finding", "root_cause", "remedy")}
        row = dict(item)
        try:
            answers = decide(state, questions(), timeout=15.0)
        except Exception as exc:  # one failed call must not lose the batch; it is recorded, not passed
            row.update({"classifier": "UNCHECKED", **UNCHECKED_FIELDS,
                        "error": f"{type(exc).__name__}: {exc}"})
            out.append(row)
            continue
        fields = {
            "vector": _field(answers, "vector", "choice"),
            "family": _field(answers, "family", "choice"),
            "defect": _field(answers, "defect", "noul"),
            "reusable": _field(answers, "reusable", "noul"),
            "detectable": _field(answers, "detectable", "noul"),
        }
        # Every field must be present and declared. A partial or invalid answer is UNCHECKED, never JEV.
        if _valid(fields):
            row["classifier"] = "JEV"
            row.update(fields)
        else:
            row.update({"classifier": "UNCHECKED", **UNCHECKED_FIELDS})
        out.append(row)
    return out


def write_atomic(path, payload):
    """Write to a unique staging file in the destination directory, then rename it into place.

    A fixed "<path>.tmp" name is shared by concurrent runs, so one run could replace or remove
    another run's staging file. mkstemp gives each run its own name.
    """
    directory = os.path.dirname(os.path.abspath(path))
    fd, tmp = tempfile.mkstemp(dir=directory, prefix=os.path.basename(path) + ".", suffix=".tmp")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            json.dump(payload, fh, indent=1, ensure_ascii=False)
            fh.write("\n")
        os.replace(tmp, path)
    except BaseException:
        if os.path.exists(tmp):
            os.remove(tmp)
        raise


def id_sev_problem(row, index):
    """Why a row's id or sev is invalid for one-line table output, or None when valid.

    Shared with summarise_classified.py so both scripts enforce identical id/sev rules.
    """
    if "id" not in row:
        return f"row {index}: missing field id"
    ident = row["id"]
    if not isinstance(ident, str):
        return f"row {index}: id must be a string"
    if not ident.strip() or not ident.isprintable():
        return f"row {index}: id must be one line of printable text, not blank"
    if "sev" not in row:
        return f"{ident}: missing field sev"
    sev = row["sev"]
    if sev is not None and not (isinstance(sev, str) and sev.isprintable()):
        return f"row {index}: sev must be one line of printable text"
    return None


def input_problem(items):
    """Validate input rows before JEV calls, matching summarise_classified.py's id/sev rules."""
    if not isinstance(items, list) or not all(isinstance(item, dict) for item in items):
        return "the input must be a list of objects"
    for index, item in enumerate(items):
        problem = id_sev_problem(item, index)
        if problem is not None:
            return problem
    return None


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("input")
    ap.add_argument("output")
    ap.add_argument("--jev-dir", required=True)
    args = ap.parse_args()
    sys.path.insert(0, os.path.abspath(args.jev_dir))
    from jev import decide  # the repo's JEV client; reads OPENROUTER_API_KEY from its checkout .env
    try:
        with open(args.input, encoding="utf-8") as fh:
            items = json.load(fh)
    except (OSError, ValueError) as exc:  # ValueError covers malformed JSON and bad encoding
        print(f"classify_review_findings: {exc}", file=sys.stderr)
        return 2
    problem = input_problem(items)
    if problem is not None:
        print(f"classify_review_findings: {problem}", file=sys.stderr)
        return 2
    rows = classify(items, decide)
    write_atomic(args.output, rows)
    unchecked = sum(1 for r in rows if r["classifier"] == "UNCHECKED")
    print(f"classified {len(rows)} items; UNCHECKED {unchecked}")
    return 1 if unchecked else 0


if __name__ == "__main__":
    raise SystemExit(main())
