#!/usr/bin/env python3
"""Commit guard (T37-W1c, I8+I9): pre-commit gate over STAGED changes only.

Reads `git diff --cached` (read-only git) or a synthetic diff via --diff-file (for testing).
Deterministic layer (any hit sets a BLOCK verdict; the remaining files are still checked):
  - key-like strings: sk-..., Bearer <token>, AKIA..., 32+ char hex/base64 on a line near key/token/secret
  - .env content: added lines that are dotenv-style assignments for secret-ish variable names
  - forbidden paths: any added file under data/, adr/, manuscript/book/, docs/history/ (Rule #0), and the files listed
    in FORBIDDEN_FILES that were moved to the private repo
  - personal email addresses (gmail, outlook and the like) in staged paths, and in added lines outside test files
  - content copied from the files moved to the private repo: 3+ added lines of one file whose normalized hash is in
    commit_guard_moved_fingerprints.txt, whatever the path
  - rename and copy destinations are checked as staged paths, also when the change carries no text hunk
Jev layer on added TEXT hunks (<=60 lines each): two noul questions per hunk:
  business_sensitive - pricing strategy, revenue split, contract terms, council decisions,
                       creator financial details, legal strategy
  secret_like        - looks like a credential, key or secret
Bands: p >= 0.8 -> BLOCK (exit 1), 0.5-0.8 -> FLAG (printed, exit 0), < 0.5 -> PASS.
Jev unavailable -> BLOCK unless COMMIT_GUARD_ALLOW_UNCHECKED=1; --no-jev -> UNCHECKED (deterministic checks only).

Usage: python3 scripts/commit_guard.py [--diff-file <path>] [--no-jev]
"""
import argparse
import hashlib
import os
import re
import subprocess
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from jev import decide  # noqa: E402

LO, HI = 0.5, 0.8
JEV_ATTEMPTS = 4  # one dropped connection must not leave a hunk unchecked
JEV_OUTAGE_AFTER = 3  # hunks in a row without a usable answer; from then on Jev counts as down
FORBIDDEN_DIRS = ("data/", "adr/", "manuscript/book/", "docs/history/", "typst_prototype/img_v3/")
# Files moved to the private repo (hex-expan-private, moved-from-public/) on 2026-12-19 (audit H1). Re-adding one is a leak.
FORBIDDEN_FILES = (
    "payments/fungies_activation_answers.md",
    "payments/fungies_activation_answers.v1-2026-09-16.md",
    "payments/DEPLOY-NOTES.md",
    "docs/backlog/sprint19-backend-cascade.md",
    "docs/qa-intel/SPINOFF_PLAN.md",
)
QUESTIONS = {
    "business_sensitive": {"type": "noul",
        "instructions": "Does this diff hunk expose business-sensitive material: pricing strategy, revenue split, "
                        "contract terms, council decisions, creator financial details, or legal strategy?",
        "criteria": {"true": "It contains such business-sensitive details.", "false": "It does not."}},
    "secret_like": {"type": "noul",
        "instructions": "Does this diff hunk look like it contains a credential, API key, token, password or secret?",
        "criteria": {"true": "It contains something secret-like.", "false": "It does not."}},
}
# Deterministic key-like patterns.
DETERMINISTIC = [
    re.compile(r"\bsk-[A-Za-z0-9_\-]{20,}"),
    re.compile(r"\bBearer\s+[A-Za-z0-9._\-]{20,}"),
    re.compile(r"\bAKIA[0-9A-Z]{16}\b"),
    re.compile(r"(?i)\b(?:key|token|secret)\b[^\n]{0,40}[A-Za-z0-9+/]{32,}\b"),
    re.compile(r"(?i)^[A-Za-z0-9_+/]{32,}$"),
]
# .env-style secret assignments (e.g. OPENROUTER_API_KEY=sk-...).
ENV_ASSIGN = re.compile(r"(?im)^[A-Z_]*(?:KEY|TOKEN|SECRET|PASSWORD)[A-Z_]*\s*=")
# A personal mailbox address (audit H1: a personal address reached the public agent ledger). Exact provider domains, with
# regional suffixes, and a right boundary so that a lookalike host (gmail.com.example) is not matched. Test fixtures may use
# made-up ones (buyer-email tests exercise mailbox normalization).
PERSONAL_EMAIL = re.compile(
    r"(?i)(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@"
    r"(?:(?:gmail|googlemail|yahoo|ymail|hotmail|outlook|live|msn|icloud|aol|gmx|protonmail|yandex)"
    r"\.(?:com|net|org|[a-z]{2})(?:\.[a-z]{2})?|me\.com|mac\.com|proton\.me|pm\.me)"
    r"(?![A-Za-z0-9-]|\.[A-Za-z0-9])"
)
# Paths and guard output: the same providers, but a dot may follow the domain, so a file named ann@gmail.com.json is caught
# and redacted. The content check keeps the strict pattern, which also refuses a following dot (gmail.com.example).
PERSONAL_EMAIL_LOOSE = re.compile(
    r"(?i)[A-Za-z0-9._%+-]+@"
    r"(?:(?:gmail|googlemail|yahoo|ymail|hotmail|outlook|live|msn|icloud|aol|gmx|protonmail|yandex)"
    r"\.(?:com|net|org|[a-z]{2})|me\.com|mac\.com|proton\.me|pm\.me)"
    # The domain must end at a path or word boundary or a dot (a file extension), so gmail.commercial is not a match.
    r"(?![A-Za-z0-9-])"
)
TEST_PATH = re.compile(r"(^|/)(__tests__|tests?)/|\.test\.[^/]+$")
FINGERPRINTS = Path(__file__).resolve().parent / "commit_guard_moved_fingerprints.txt"
MOVED_LINE_THRESHOLD = 3


def has_personal_email(text):
    """Cheap pre-check first: the pattern is only run on text that holds an @."""
    return "@" in text and PERSONAL_EMAIL.search(text) is not None


def path_has_personal_email(path):
    """A staged path holds a personal address, also when a file extension follows it."""
    return "@" in path and PERSONAL_EMAIL_LOOSE.search(path) is not None


def say(msg):
    """Print a guard line with any personal address redacted: the guard's output is public in CI logs."""
    print(PERSONAL_EMAIL_LOOSE.sub("[personal address]", msg) if "@" in msg else msg)


def _line_hash(line):
    norm = re.sub(r"\s+", " ", line.strip()).lower()
    return hashlib.sha256(norm.encode()).hexdigest()[:16] if len(norm) >= 40 else None


def load_fingerprints(path=FINGERPRINTS):
    """Hashes of lines moved to the private repo, or None when the manifest cannot be read (the caller fails closed)."""
    try:
        text = path.read_text(encoding="utf-8")
    except OSError:
        return None
    return {line.strip() for line in text.splitlines() if line.strip() and not line.startswith("#")}


def unquote_git_path(raw):
    """Git C-quotes a path with special bytes (\"b/\\303\\251quipe.md\"); return the plain path."""
    if not (raw.startswith('"') and raw.endswith('"')):
        return raw
    body, out, i = raw[1:-1], bytearray(), 0
    simple = {"n": 10, "t": 9, "r": 13, '"': 34, "\\": 92, "a": 7, "b": 8, "f": 12, "v": 11}
    while i < len(body):
        ch = body[i]
        if ch == "\\" and i + 1 < len(body):
            nxt = body[i + 1]
            if nxt in "01234567" and re.match(r"[0-7]{3}", body[i + 1:i + 4]):
                out.append(int(body[i + 1:i + 4], 8))
                i += 4
                continue
            out.append(simple.get(nxt, ord(nxt)))
            i += 2
            continue
        out.extend(ch.encode("utf-8"))
        i += 1
    return out.decode("utf-8", errors="replace")


def _strip_side(path, side):
    path = unquote_git_path(path)
    return path[2:] if path.startswith(side + "/") else path


def _chunks(lines):
    """Split added lines into Jev-sized chunks. Every line reaches the checks; none is dropped."""
    return [lines[i:i + 60] for i in range(0, len(lines), 60)]


def hunks(diff_text):
    """[(file, [added lines])] grouped per file, each hunk split into chunks of at most 60 lines.

    A `+++ ` line is a file header only directly after a `--- ` line in the header block of a `diff --git`.
    Supports standard git diffs and combined merge diffs (diff --cc / diff --combined).
    An added line whose content starts with `++` (diff line `+++...`) is content and is kept, so it reaches the checks.
    """
    out, cur_file, cur_adds = [], None, []
    in_header = False
    prefix_len = 1

    def flush():
        if cur_file and cur_adds:
            out.extend((cur_file, c) for c in _chunks(cur_adds))

    # Split on LF only: splitlines() also breaks on U+2028, VT, FF and others, which would cut one physical added line
    # into an unprefixed fragment that is then dropped unchecked.
    for raw in diff_text.split("\n"):
        line = raw[:-1] if raw.endswith("\r") else raw
        if line.startswith("diff --"):
            flush()
            cur_file, cur_adds, in_header = None, [], True
            prefix_len = 1
            parts = line.split()
            if len(parts) >= 3 and parts[1] in ("--cc", "--combined"):
                cur_file = parts[2]
        elif in_header and line.startswith("--- "):
            continue  # old-file header, never content
        elif in_header and line.startswith("+++ "):
            in_header = False
            if line.startswith("+++ /dev/null"):
                cur_file = "/dev/null"
            else:
                target = _strip_side(line[4:].rstrip("\t"), "b")
                if target != line[4:]:
                    cur_file = target
        elif line.startswith("@@"):
            flush()
            cur_adds, in_header = [], False
            lead_at = len(line) - len(line.lstrip("@"))
            prefix_len = max(1, lead_at - 1)
        elif len(line) >= prefix_len and line[:prefix_len].count("+") > 0:
            cur_adds.append(line[prefix_len:])
        elif len(line) >= prefix_len and line[:prefix_len].count("-") > 0:
            flush()
            cur_adds = []
    flush()
    return out


def _probability(answers, name):
    """The probability Jev gave for one question, or None when it is missing or not a number from 0 to 1."""
    answer = answers.get(name) if isinstance(answers, dict) else None
    value = answer.get("noul") if isinstance(answer, dict) else None
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    return value if 0 <= value <= 1 else None  # NaN fails this comparison too


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--diff-file")
    ap.add_argument("--no-jev", action="store_true")
    args = ap.parse_args()
    if args.diff_file:
        diff = Path(args.diff_file).read_text(encoding="utf-8", errors="replace")
    else:
        diff = subprocess.run(["git", "diff", "--cached"], capture_output=True, text=True, errors="replace").stdout

    worst, flags = 0, []
    # binary files (images) have no "+++ b/" line, so take staged names from git itself as well
    paths = {_strip_side(p, "b") for p in re.findall(r"^\+\+\+ (\"?b/.+?)\t?$", diff, re.M)}
    # A rename or copy with no text change has no +++ header; its destination is still a staged path.
    paths |= {unquote_git_path(p) for p in re.findall(r"^(?:rename|copy) to (.+)$", diff, re.M)}
    paths |= set(re.findall(r"^diff --(?:cc|combined) (.+)$", diff, re.M))
    paths |= set(re.findall(r"^Binary files .* and b/(.+) differ$", diff, re.M))
    if not args.diff_file:
        # --diff-filter=d: deletions are allowed (untracking a forbidden file is the fix, not a leak)
        paths |= set(subprocess.run(["git", "diff", "--cached", "--name-only", "--diff-filter=d", "-z"],
                                    capture_output=True, text=True).stdout.split("\0")) - {""}
    for path in sorted(paths):
        if any(path == d.rstrip("/") or path.startswith(d) for d in FORBIDDEN_DIRS) or path in FORBIDDEN_FILES:
            say(f"BLOCK: forbidden path staged: {path}")
            worst = 1
        if path_has_personal_email(path):
            say("BLOCK: personal email address in a staged path")
            worst = 1
    fingerprints = load_fingerprints()
    if fingerprints is None:
        # Fail closed: without the manifest a re-added private file would pass unseen.
        say(f"BLOCK: moved-content fingerprint manifest unreadable: {FINGERPRINTS.name}")
        worst = 1
    elif fingerprints:
        per_file = {}
        for fname, adds in hunks(diff):
            per_file.setdefault(fname, set()).update(h for h in map(_line_hash, adds) if h and h in fingerprints)
        for fname, matched in sorted(per_file.items()):
            if len(matched) >= MOVED_LINE_THRESHOLD:
                say(f"BLOCK: {len(matched)} lines in {fname} match a file moved to the private repo")
                worst = 1
    allow_unchecked = os.environ.get("COMMIT_GUARD_ALLOW_UNCHECKED") == "1"
    unanswered = 0
    for fname, adds in hunks(diff):
        blob = "\n".join(adds)
        base = fname.rsplit("/", 1)[-1]
        if (base.startswith(".env") and base != ".env.example") or ENV_ASSIGN.search(blob):
            say(f"BLOCK: .env / secret assignment content in {fname}")
            worst = 1
            continue
        if not TEST_PATH.search(fname) and any(has_personal_email(line) for line in adds):
            # The address itself is not printed: the guard's output is public in CI logs.
            say(f"BLOCK: personal email address in {fname}")
            worst = 1
            continue
        for line in adds:
            if any(rx.search(line) for rx in DETERMINISTIC):
                say(f"BLOCK: key-like string in {fname}: {line[:80]}")
                worst = 1
                break
        else:
            if args.no_jev:
                flags.append((fname, None, "UNCHECKED (Jev off)"))
                continue
            # Outage: override off, the commit is already blocked, so later hunks get no call.
            # Override on, unchecked hunks pass, so each later hunk still gets one call.
            outage = unanswered >= JEV_OUTAGE_AFTER
            a = None if outage and not allow_unchecked else decide(
                {"file": fname, "hunk": blob}, QUESTIONS, timeout=20, attempts=1 if outage else JEV_ATTEMPTS)
            scores = [_probability(a, name) for name in ("business_sensitive", "secret_like")]
            p = max((s for s in scores if s is not None), default=0)
            if None in scores:
                unanswered += 1
                if p < HI:
                    # Fail closed: without two usable answers a hunk is not a pass. Only the override env var lets it through.
                    flags.append((fname, None, "UNCHECKED (Jev unavailable)"))
                    continue
            else:
                unanswered = 0
            if p >= HI:
                say(f"BLOCK: Jev p={p:.2f} on {fname}")
                worst = 1
            elif p >= LO:
                flags.append((fname, p, "FLAG"))
            else:
                flags.append((fname, p, "PASS"))
    for fname, p, v in flags:
        say(f"{v}{'' if p is None else f' (p={p:.2f})'}: {fname}")
    checked = sum(1 for _, p, _ in flags if p is not None)
    unavailable = sum(1 for _, _, v in flags if v == "UNCHECKED (Jev unavailable)")
    if unavailable:
        if allow_unchecked:
            say(f"WARNING: {unavailable} hunk(s) NOT checked by Jev. COMMIT_GUARD_ALLOW_UNCHECKED=1 lets them through.")
        else:
            say(f"BLOCK: {unavailable} hunk(s) NOT checked by Jev (unavailable). Retry, or set COMMIT_GUARD_ALLOW_UNCHECKED=1 to override.")
            worst = 1
    if args.no_jev:
        verdict = "BLOCK" if worst else "CLEAR"
        say(f"COMMIT-GUARD: {verdict} (deterministic checks only: --no-jev)")
    else:
        verdict = "BLOCK" if worst else ("CLEAR-WITH-UNCHECKED" if unavailable else "CLEAR")
        say(f"COMMIT-GUARD: {verdict} (checked {checked}, unchecked {unavailable})")
    sys.exit(worst)


if __name__ == "__main__":
    main()
