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
REPO = pathlib.Path(__file__).resolve().parent.parent


def _env_candidates(base):
    """This checkout's .env first, then the main worktree's. A git worktree has no .env of its own:
    the repo's ignored files live in the common git dir, so the key must be read from the main checkout."""
    yield base / ".env"
    try:
        common = subprocess.run(["git", "rev-parse", "--path-format=absolute", "--git-common-dir"], cwd=base,
                                capture_output=True, text=True, timeout=5, check=True).stdout.strip()
    except (OSError, subprocess.SubprocessError):  # no git (CI tarball): only this checkout's .env applies
        return
    yield pathlib.Path(common).parent / ".env"


def _key(base=REPO):
    if os.environ.get("OPENROUTER_API_KEY"):
        return os.environ["OPENROUTER_API_KEY"]
    for env in _env_candidates(base):
        if not env.exists():  # CI / fresh clone: no key -> callers fall back to UNCHECKED
            continue
        for line in env.read_text().splitlines():
            if line.startswith("OPENROUTER_API_KEY="):
                value = line.split("=", 1)[1].strip().strip('"')
                if value:  # an empty placeholder line must not hide a real key further down
                    return value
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
