"""Minimal client for TypeSafe Jev (OpenRouter Decisions API): typed yes/no, choice and score answers
with calibrated probabilities. Failures (provider not allowed, timeout, bad response) return None and
log the reason to stderr, so every call site must keep a fallback path.

    from jev import decide
    a = decide({"before": b, "after": a}, {"adds_fact": {"type": "noul", "instructions": "...",
               "criteria": {"true": "...", "false": "..."}}})
    if a and a["adds_fact"]["noul"] > 0.8: ...

Requires OPENROUTER_API_KEY in .env and "TypeSafe" in the account's allowed providers.
"""
import json
import os
import pathlib
import subprocess
import sys
import urllib.request

URL = "https://openrouter.ai/api/alpha/decisions"
MODEL = "~typesafe/jev-latest"


def _repo_root():
    """Checkout whose .env applies. The commit guard sets COMMIT_GUARD_REPO_ROOT to the checkout it judges,
    because its trusted copy runs from the git dir and the parent of this file is then not the checkout.
    Without the variable, the checkout is the parent of this file's directory (scripts/..)."""
    override = os.environ.get("COMMIT_GUARD_REPO_ROOT")
    return pathlib.Path(override) if override else pathlib.Path(__file__).resolve().parent.parent


def _common_env():
    """Return the main checkout's .env when running inside a linked worktree.

    The main checkout is the first `worktree` entry of `git worktree list --porcelain`. With
    `git init --separate-git-dir` git lists the git dir itself there and records no checkout path,
    so no path is returned. The parent of the git dir is not the checkout, and loading a .env from
    it would be wrong.
    """
    cwd = _repo_root()
    try:
        common_dir = subprocess.check_output(
            ["git", "rev-parse", "--path-format=absolute", "--git-common-dir"],
            cwd=cwd,
            stderr=subprocess.DEVNULL,
            text=True,
            timeout=2,
        ).strip()
        if not common_dir:
            print("jev: common-dir .env lookup skipped: git rev-parse --git-common-dir returned an empty path",
                  file=sys.stderr)
            return None
        listing = subprocess.check_output(
            ["git", "worktree", "list", "--porcelain"],
            cwd=cwd,
            stderr=subprocess.DEVNULL,
            text=True,
            timeout=2,
        )
        common = pathlib.Path(common_dir).resolve()
        for line in listing.splitlines():
            if line.startswith("worktree "):
                main = pathlib.Path(line[len("worktree "):]).resolve()
                if main == common:
                    print("jev: no main checkout recorded (separate git dir); common .env lookup skipped", file=sys.stderr)
                    return None
                return main / ".env"
    except Exception as exc:
        print(f"jev: common-dir .env lookup skipped: {exc}", file=sys.stderr)
    return None


def _key():
    if os.environ.get("OPENROUTER_API_KEY"):
        return os.environ["OPENROUTER_API_KEY"]
    candidates = [_repo_root() / ".env"]
    common_env = _common_env()
    if common_env and common_env not in candidates:
        candidates.append(common_env)
    for env in candidates:
        if not env.exists():
            continue
        try:
            content = env.read_text(encoding="utf-8")
        except (OSError, UnicodeDecodeError) as exc:
            print(f"jev: could not read {env.name}: {type(exc).__name__}", file=sys.stderr)
            continue
        for line in content.splitlines():
            if line.startswith("OPENROUTER_API_KEY="):
                return line.split("=", 1)[1].strip().strip('"')
    return None


def decide(state, questions, timeout=5.0):
    """state: str | dict | list; questions: {name: {type: noul|choice|score, instructions, criteria}}.
    Returns the `answers` dict, or None on any failure."""
    key = _key()
    if not key:
        print("jev: no OPENROUTER_API_KEY found; returning None", file=sys.stderr)
        return None
    body = json.dumps({"model": MODEL, "state": state, "questions": questions}).encode()
    req = urllib.request.Request(URL, data=body, headers={
        "Authorization": "Bearer " + key, "Content-Type": "application/json",
        "HTTP-Referer": "https://github.com/Hex-Tech-Lab/hex-expan-press", "X-Title": "ExpanPress Jev"})
    try:
        return json.load(urllib.request.urlopen(req, timeout=timeout)).get("answers")
    except Exception as exc:  # any failure is a None the caller must treat as unchecked; the reason is logged
        status = getattr(exc, "code", None)
        print(f"jev: call failed: {type(exc).__name__}" + (f" HTTP {status}" if status else "") + f": {exc}",
              file=sys.stderr)
        return None


if __name__ == "__main__":
    ans = decide("Help! My payouts have been failing for 3 days.", {"is_urgent": {
        "type": "noul", "instructions": "Does this message convey urgency?",
        "criteria": {"true": "Explicitly time-sensitive", "false": "No urgency expressed"}}})
    print("Jev unavailable (check the OpenRouter allowed providers: add TypeSafe)" if ans is None else ans)
