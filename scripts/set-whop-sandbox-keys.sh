#!/usr/bin/env bash
# Stores the Whop SANDBOX API key and webhook secret in the repo .env. Both values are typed at hidden prompts,
# so they never appear in chat, shell history, logs or command arguments. Run it in your own terminal:
#   ! ./scripts/set-whop-sandbox-keys.sh
#
# Sandbox only. Whop's sandbox keys are created at https://sandbox.whop.com/dashboard/developer and share no
# accounts, keys or webhooks with production. The production key is never entered here.
# Usage: set-whop-sandbox-keys.sh [path/to/.env]
#   Default .env: the main repository's .env (the same file for every worktree), not the worktree's.
set -euo pipefail

API_VAR_NAME="WHOP_SANDBOX_API_KEY"
SIGNING_VAR_NAME="WHOP_SANDBOX_WEBHOOK_SECRET"
REPO_ROOT="$(dirname "$(git rev-parse --path-format=absolute --git-common-dir)")"
ENV_FILE="${1:-$REPO_ROOT/.env}"

read -r -s -p "Paste the Whop SANDBOX API key (input hidden), then press Enter: " API_KEY
echo
if [[ -z "$API_KEY" || "$API_KEY" =~ [[:space:]] ]]; then
  echo "Not saved: the API key is empty or contains whitespace." >&2
  exit 1
fi

read -r -s -p "Paste the sandbox webhook signing secret, which starts with ws_ (input hidden), or press Enter to skip for now: " SECRET
echo
# Optional: the webhook is created later, once a public HTTPS URL exists. Skipping leaves any existing secret line untouched.
# Whop's docs: the secret is a "ws_" string, passed to the helper exactly as given (never stripped or base64-encoded).
if [[ -n "$SECRET" && ( "$SECRET" != ws_?* || "$SECRET" =~ [[:space:]] ) ]]; then
  unset API_KEY SECRET
  echo "Not saved: the webhook secret must start with ws_ followed by the secret itself, and contain no whitespace (or leave it empty to skip)." >&2
  exit 1
fi

DIR="$(dirname "$ENV_FILE")"
TMP="$(mktemp "$DIR/.env.whop.XXXXXX")"
trap 'rm -f "$TMP"' EXIT
chmod 600 "$TMP"

# Keep every other line; drop any previous value for the keys being written; append the new values.
if [[ -f "$ENV_FILE" ]]; then
  if [[ -n "$SECRET" ]]; then
    sed -e "/^${API_VAR_NAME}=/d" -e "/^${SIGNING_VAR_NAME}=/d" "$ENV_FILE" > "$TMP"
  else
    sed -e "/^${API_VAR_NAME}=/d" "$ENV_FILE" > "$TMP"
  fi
  if [[ -s "$TMP" && -n "$(tail -c 1 "$TMP")" ]]; then
    printf '\n' >> "$TMP"
  fi
fi
printf '%s=%s\n' "$API_VAR_NAME" "$API_KEY" >> "$TMP"
if [[ -n "$SECRET" ]]; then
  printf '%s=%s\n' "$SIGNING_VAR_NAME" "$SECRET" >> "$TMP"
fi
unset API_KEY SECRET

mv "$TMP" "$ENV_FILE"
trap - EXIT
chmod 600 "$ENV_FILE"
echo "Saved $API_VAR_NAME to $ENV_FILE (value not shown)."
if [[ -n "$(rg -N "^${SIGNING_VAR_NAME}=" "$ENV_FILE" || true)" ]]; then
  echo "$SIGNING_VAR_NAME is set in $ENV_FILE (value not shown)."
else
  echo "$SIGNING_VAR_NAME skipped: run this script again when the webhook exists to add it."
fi
