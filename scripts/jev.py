"""Minimal client for TypeSafe Jev (OpenRouter Decisions API): typed yes/no, choice and score answers
with calibrated probabilities. Failures (provider not allowed, timeout, bad response) return None and
log the reason to stderr, so every call site must keep a fallback path.

    from jev import decide
    a = decide({"before": b, "after": a}, {"adds_fact": {"type": "noul", "instructions": "...",
               "criteria": {"true": "...", "false": "..."}}})
    if a and a["adds_fact"]["noul"] > 0.8: ...

Pass attempts=N for up to N tries in total on transient failures; the default is one.

Requires OPENROUTER_API_KEY in .env and "TypeSafe" in the account's allowed providers.
"""
import http.client
import json
import os
import pathlib
import ssl
import subprocess
import sys
import time
import urllib.error
import urllib.request

URL = "https://openrouter.ai/api/alpha/decisions"
MODEL = "~typesafe/jev-latest"


def _common_env():
    """Return the main repo .env when running inside a linked git worktree."""
    try:
        common_dir = subprocess.check_output(
            ["git", "rev-parse", "--path-format=absolute", "--git-common-dir"],
            cwd=pathlib.Path(__file__).resolve().parent.parent,
            stderr=subprocess.DEVNULL,
            text=True,
            timeout=2,
        ).strip()
        if common_dir:
            return pathlib.Path(common_dir).parent / ".env"
    except Exception as exc:
        print(f"jev: common-dir .env lookup skipped: {exc}", file=sys.stderr)
    return None


def _key():
    if os.environ.get("OPENROUTER_API_KEY"):
        return os.environ["OPENROUTER_API_KEY"]
    candidates = [pathlib.Path(__file__).resolve().parent.parent / ".env"]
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


def _is_transient(exc):
    """True when a later attempt can succeed: a connection, timeout, TLS or broken HTTP response error, 408, 429 or 5xx. An
    untrusted certificate is not transient."""
    if isinstance(exc, urllib.error.HTTPError):
        return exc.code in (408, 429) or exc.code >= 500
    cause = exc.reason if isinstance(exc, urllib.error.URLError) else exc
    if isinstance(cause, ssl.SSLCertVerificationError):
        return False  # a certificate failure does not clear on retry
    return isinstance(exc, (urllib.error.URLError, TimeoutError, ConnectionError, ssl.SSLError,
                            http.client.HTTPException))


def decide(state, questions, timeout=5.0, attempts=1):
    """state: str | dict | list; questions: {name: {type: noul|choice|score, instructions, criteria}}.
    Returns the `answers` dict, or None when there is no key or on any call or response failure. attempts > 1 retries transient
    failures only, waiting 1, 2, 4... seconds between them; anything but a whole number from 1
    raises ValueError. timeout is the socket timeout of each attempt, not a deadline."""
    if type(attempts) is not int or attempts < 1:
        raise ValueError("attempts must be a whole number from 1")
    key = _key()
    if not key:
        print("jev: no OPENROUTER_API_KEY found; returning None", file=sys.stderr)
        return None
    payload = json.dumps({"model": MODEL, "state": state, "questions": questions}).encode()
    req = urllib.request.Request(URL, data=payload, headers={
        "Authorization": "Bearer " + key, "Content-Type": "application/json",
        "HTTP-Referer": "https://github.com/Hex-Tech-Lab/hex-expan-press", "X-Title": "ExpanPress Jev"})
    for attempt in range(1, attempts + 1):
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                body = json.load(resp)
            answers = body.get("answers") if isinstance(body, dict) else None
            if not isinstance(answers, dict):
                raise ValueError("response has no answers object")
            return answers
        except Exception as exc:  # any failure is a None the caller must treat as unchecked; the reason is logged
            status = getattr(exc, "code", None)
            print(f"jev: call failed: {type(exc).__name__}" + (f" HTTP {status}" if status else "")
                  + f": {exc} (attempt {attempt} of {attempts})", file=sys.stderr)
            if attempt == attempts or not _is_transient(exc):
                return None
            time.sleep(2 ** (attempt - 1))
    return None


if __name__ == "__main__":
    ans = decide("Help! My payouts have been failing for 3 days.", {"is_urgent": {
        "type": "noul", "instructions": "Does this message convey urgency?",
        "criteria": {"true": "Explicitly time-sensitive", "false": "No urgency expressed"}}})
    print("Jev unavailable (check the OpenRouter allowed providers: add TypeSafe)" if ans is None else ans)
