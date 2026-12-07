"""Print the reasoning effort values each OpenRouter model accepts.

Usage:
  python3 model_efforts.py <model-id> [<model-id> ...]

Reads the public model list (GET https://openrouter.ai/api/v1/models, no key needed)
and prints, per model, the supported_efforts array (highest first), the default effort,
and whether reasoning is mandatory. Exits 2 with a named error if a model id is unknown.

Why: OpenRouter rejects a reasoning.effort value that is not in the model's
supported_efforts list (for example "minimal" for anthropic/claude-haiku-5.5).
Look the value up here before sending it.
"""
import json
import sys
import urllib.error
import urllib.request

MODELS_URL = "https://openrouter.ai/api/v1/models"


def fetch_models():
    try:
        with urllib.request.urlopen(MODELS_URL, timeout=60) as resp:
            return json.load(resp)["data"]
    except urllib.error.URLError as exc:
        raise SystemExit(f"Could not read {MODELS_URL}: {exc}. Nothing checked.")


def efforts_for(model):
    cfg = model.get("reasoning") or {}
    return {
        "supported_efforts": cfg.get("supported_efforts"),
        "default_effort": cfg.get("default_effort"),
        "mandatory": cfg.get("mandatory", False),
    }


def main(argv):
    if not argv:
        raise SystemExit(__doc__)
    by_id = {m["id"]: m for m in fetch_models()}
    status = 0
    for model_id in argv:
        model = by_id.get(model_id)
        if model is None:
            print(f"{model_id}: 404 Not Found in the OpenRouter model list")
            status = 2
            continue
        info = efforts_for(model)
        print(model_id)
        print(f"  supported_efforts: {info['supported_efforts']}")
        print(f"  default_effort:    {info['default_effort']}")
        print(f"  mandatory:         {info['mandatory']}")
    return status


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
