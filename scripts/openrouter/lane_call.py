"""One review or task lane call through OpenRouter with a per-function app name.

Usage:
  uv run --with openai python3 lane_call.py <review|task> <prompt-file>

Roles (approved by founder, decision 1 of 6.2):
  review -> openai/gpt-6.2-sol, reasoning effort low, X-Title OC-hex-expan-review
  task   -> anthropic/claude-haiku-5.5, reasoning effort high, X-Title OC-hex-expan-task

The key is read from OPENROUTER_API_KEY in the project .env and is never printed.
LANE_BASE_URL overrides the endpoint (used only for localhost header capture).
"""
import json
import os
import sys
import urllib.error
import urllib.request

from openai import OpenAI

ROLES = {
    "review": {
        "model": "openai/gpt-6.2-sol",
        "effort": "low",
        "title": "OC-hex-expan-review",
    },
    "task": {
        "model": "anthropic/claude-haiku-5.5",
        "effort": "high",
        "title": "OC-hex-expan-task",
    },
}
REFERER = "https://github.com/Hex-Tech-Lab/hex-expan-press"
ENV_FILE = "/home/kellyb_dev/projects/hex-expan/.env"
MODELS_URL = "https://openrouter.ai/api/v1/models"  # public, no key; always the real endpoint


def check_effort(model_id, effort):
    """Fail loud before any paid call if the model does not accept this effort value.

    Source: each model's reasoning.supported_efforts in GET /api/v1/models.
    Recipe: ~/.claude/recipes/openrouter-reasoning-effort-per-model.md
    """
    try:
        with urllib.request.urlopen(MODELS_URL, timeout=60) as resp:
            models = json.load(resp)["data"]
    except urllib.error.URLError as exc:
        raise SystemExit(f"Could not read {MODELS_URL}: {exc}. No request sent.")
    model = next((m for m in models if m["id"] == model_id), None)
    if model is None:
        raise SystemExit(f"404 Not Found: {model_id} is not in the OpenRouter model list. No request sent.")
    supported = (model.get("reasoning") or {}).get("supported_efforts") or []
    if effort not in supported:
        raise SystemExit(
            f"{effort!r} is not a supported effort for {model_id}. Supported: {supported}. No request sent."
        )


def load_key(path):
    with open(path, encoding="utf-8") as fh:
        for line in fh:
            if line.startswith("OPENROUTER_API_KEY="):
                return line.split("=", 1)[1].strip().strip('"').strip("'")
    raise SystemExit("OPENROUTER_API_KEY not found in .env. No request sent.")


def main():
    if len(sys.argv) != 3 or sys.argv[1] not in ROLES:
        raise SystemExit(__doc__)
    role = ROLES[sys.argv[1]]
    check_effort(role["model"], role["effort"])
    with open(sys.argv[2], encoding="utf-8") as fh:
        prompt = fh.read()
    client = OpenAI(
        api_key=load_key(ENV_FILE),
        base_url=os.environ.get("LANE_BASE_URL", "https://openrouter.ai/api/v1"),
        default_headers={"X-Title": role["title"], "HTTP-Referer": REFERER},
    )
    resp = client.chat.completions.create(
        model=role["model"],
        messages=[{"role": "user", "content": prompt}],
        extra_body={"reasoning": {"effort": role["effort"]}},
    )
    print(resp.choices[0].message.content)


if __name__ == "__main__":
    main()
