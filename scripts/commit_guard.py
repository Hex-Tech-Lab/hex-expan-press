#!/usr/bin/env python3
"""Commit guard (T37-W1c, I8+I9): pre-commit gate over STAGED changes; CI runs it per commit.

Reads `git diff --cached` (read-only git), or the diff in --diff-file (CI and tests).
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
Limits come from commit_guard_settings.json; a missing or invalid file, or a looser limit than the bounds below, blocks
whatever the override (--no-jev does not read it). p >= block_at -> BLOCK (exit 1), even if the other score is unusable;
p >= flag_at -> FLAG (printed, exit 0); below that -> PASS.
Transient Jev errors are retried. A hunk without two usable scores, and with none at block_at or above, -> BLOCK, unless
COMMIT_GUARD_ALLOW_UNCHECKED=1 lets it through (CLEAR-WITH-UNCHECKED). After outage_after such hunks in a row Jev counts as
down: later hunks get no call, or one attempt each with the override. --no-jev -> UNCHECKED (deterministic checks only).
Verdict lines (BLOCK, FLAG, PASS, UNCHECKED) go to stdout; the reason a Jev call or score failed goes to stderr.

Usage: python3 scripts/commit_guard.py [--diff-file <path>] [--no-jev]
"""
import argparse
import hashlib
import json
import os
import re
import subprocess
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from jev import decide  # noqa: E402

# Kept beside the script, not in the app's settings registry: the guard runs in git hooks and from an archived scripts/ in CI.
SETTINGS = Path(__file__).resolve().parent / "commit_guard_settings.json"
# The guard reads the settings file from the working tree, where the author of the commit can edit it. These bounds keep it
# from loosening the guard: no higher flag or block limit, and no shorter wait, which would leave more hunks unchecked.
MAX_FLAG_AT, MAX_BLOCK_AT = 0.5, 0.8
MIN_TIMEOUT, MAX_TIMEOUT = 20, 600  # seconds, for each attempt; a longer wait only gives a real answer more time to arrive
MAX_ATTEMPTS = 3  # AGENTS.md: at most 3 attempts for one OpenRouter call
MAX_OUTAGE_AFTER = 3  # a higher cut-off only repeats the full retries on more hunks while Jev is down
SETTING_NAMES = {"flag_at", "block_at", "timeout_seconds", "attempts", "outage_after"}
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


def say(msg, file=None):
    """Print a guard line with any personal address redacted: the guard's output is public in CI logs."""
    print(PERSONAL_EMAIL_LOOSE.sub("[personal address]", msg) if "@" in msg else msg, file=file)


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


def _is_number(value):
    return isinstance(value, (int, float)) and not isinstance(value, bool)


def load_settings():
    """The Jev limits from commit_guard_settings.json. Raises OSError or ValueError with the reason when the file is missing or
    invalid (the caller blocks). timeout_seconds applies to each attempt, not to the whole hunk."""
    s = json.loads(SETTINGS.read_text(encoding="utf-8"))
    if not isinstance(s, dict) or set(s) != SETTING_NAMES:
        raise ValueError(f"expected exactly these keys: {', '.join(sorted(SETTING_NAMES))}")
    if not all(_is_number(v) for v in s.values()):
        raise ValueError("every value must be a number")
    if not 0 < s["flag_at"] < s["block_at"]:
        raise ValueError("flag_at must be above 0 and below block_at")
    if s["flag_at"] > MAX_FLAG_AT or s["block_at"] > MAX_BLOCK_AT:
        raise ValueError(f"flag_at must be at most {MAX_FLAG_AT} and block_at at most {MAX_BLOCK_AT}")
    if not MIN_TIMEOUT <= s["timeout_seconds"] <= MAX_TIMEOUT:
        raise ValueError(f"timeout_seconds must be from {MIN_TIMEOUT} to {MAX_TIMEOUT}")
    if not all(isinstance(s[k], int) and s[k] >= 1 for k in ("attempts", "outage_after")):
        raise ValueError("attempts and outage_after must be whole numbers from 1")
    if s["attempts"] > MAX_ATTEMPTS or s["outage_after"] > MAX_OUTAGE_AFTER:
        raise ValueError(f"attempts must be at most {MAX_ATTEMPTS} and outage_after at most {MAX_OUTAGE_AFTER}")
    return s


def _probability(answers, name, fname):
    """The probability Jev gave for one question, from 0 to 1. A score of 1 or more counts as 1.0, so it blocks. None means
    unusable: missing, NaN, negative or not a number. That is logged here, except when there are no answers at all: decide()
    or the outage line has already said why."""
    if answers is None:
        return None
    answer = answers.get(name) if isinstance(answers, dict) else None
    value = answer.get("noul") if isinstance(answer, dict) else None
    if isinstance(value, (int, float)) and value >= 1:
        return 1.0  # also True, infinity and out-of-range values; the hunk blocks even with the override
    if _is_number(value) and 0 <= value <= 1:  # NaN compares false to everything
        return value
    say(f"commit-guard: unusable {name} score in {fname}: {type(value).__name__}", file=sys.stderr)
    return None


def _staged(*args):
    """Output of `git diff --cached`, or exit with a BLOCK: a failed git call must not look like an empty commit."""
    try:
        r = subprocess.run(["git", "diff", "--cached", *args], capture_output=True, text=True, errors="replace")
    except OSError as exc:
        say(f"BLOCK: git could not be run: {exc.strerror}")
        sys.exit(1)
    if r.returncode != 0:
        say(f"BLOCK: git could not list the staged changes (exit {r.returncode}): {r.stderr.strip()[:200]}")
        sys.exit(1)
    return r.stdout


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--diff-file")
    ap.add_argument("--no-jev", action="store_true")
    args = ap.parse_args()
    if args.diff_file:
        diff = Path(args.diff_file).read_text(encoding="utf-8", errors="replace")
    else:
        diff = _staged()

    worst, flags = 0, []
    # binary files (images) have no "+++ b/" line, so take staged names from git itself as well
    paths = {_strip_side(p, "b") for p in re.findall(r"^\+\+\+ (\"?b/.+?)\t?$", diff, re.M)}
    # A rename or copy with no text change has no +++ header; its destination is still a staged path.
    paths |= {unquote_git_path(p) for p in re.findall(r"^(?:rename|copy) to (.+)$", diff, re.M)}
    paths |= set(re.findall(r"^diff --(?:cc|combined) (.+)$", diff, re.M))
    paths |= set(re.findall(r"^Binary files .* and b/(.+) differ$", diff, re.M))
    if not args.diff_file:
        # --diff-filter=d: deletions are allowed (untracking a forbidden file is the fix, not a leak)
        paths |= set(_staged("--name-only", "--diff-filter=d", "-z").split("\0")) - {""}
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
    limits = None
    if not args.no_jev:
        try:
            limits = load_settings()
        except (OSError, ValueError) as exc:
            reason = exc.strerror if isinstance(exc, OSError) else exc
            say(f"BLOCK: guard settings missing or invalid: {SETTINGS.name}: {reason}")
            worst = 1
    checked = 0  # hunks that got a verdict from Jev
    unanswered = 0  # hunks in a row without two usable scores; a hunk the rules above already blocked does not count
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
                say(f"BLOCK: key-like string in {fname} (text not shown: this output is public in CI logs)")
                worst = 1
                break
        else:
            if args.no_jev:
                flags.append((fname, None, "UNCHECKED (Jev off)"))
                continue
            if limits is None:
                flags.append((fname, None, "UNCHECKED (no settings)"))
                continue
            # Outage: override off, the commit will block at the end, so later hunks get no call.
            # Override on, unchecked hunks pass, so each later hunk still gets one call.
            outage = unanswered >= limits["outage_after"]
            a = None if outage and not allow_unchecked else decide(
                {"file": fname, "hunk": blob}, QUESTIONS, timeout=limits["timeout_seconds"],
                attempts=1 if outage else limits["attempts"])
            scores = [_probability(a, name, fname) for name in ("business_sensitive", "secret_like")]
            p = max((s for s in scores if s is not None), default=0)
            if None in scores:
                unanswered += 1
                if unanswered == limits["outage_after"]:
                    say(f"commit-guard: Jev counts as down after {unanswered} hunks in a row", file=sys.stderr)
                if p < limits["block_at"]:
                    # Fail closed: without two usable answers a hunk is not a pass. Only the override env var lets it through.
                    flags.append((fname, None, "UNCHECKED (Jev unavailable)"))
                    continue
            else:
                unanswered = 0
            checked += 1
            if p >= limits["block_at"]:
                say(f"BLOCK: Jev p={p:.2f} on {fname}")
                worst = 1
            elif p >= limits["flag_at"]:
                flags.append((fname, p, "FLAG"))
            else:
                flags.append((fname, p, "PASS"))
    for fname, p, v in flags:
        say(f"{v}{'' if p is None else f' (p={p:.2f})'}: {fname}")
    unchecked = sum(1 for _, p, _ in flags if p is None)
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
        say(f"COMMIT-GUARD: {verdict} (checked {checked}, unchecked {unchecked})")
    sys.exit(worst)


if __name__ == "__main__":
    main()
