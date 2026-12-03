#!/usr/bin/env bash
# Sets the Supabase TEST project env vars (SUPABASE_URL, SUPABASE_SECRET_KEY, SUPABASE_PUBLISHABLE_KEY)
# into the Vercel Preview environment for branch feat/whop-sandbox-clean.
# Secrets are typed at hidden prompts and piped via stdin to Vercel CLI, never passed as CLI arguments or echoed.
# Run in your own terminal:
#   ! ./scripts/set-supabase-test-preview-env.sh
#
# Test/sandbox project only (wmagphohfsbjolssqctf). Never enter production keys or point at production.
set -euo pipefail

BRANCH="feat/whop-sandbox-clean"
EXPECTED_HOST="wmagphohfsbjolssqctf.supabase.co"
SUPABASE_URL_VALUE="https://${EXPECTED_HOST}"

WORKTREE_ROOT="$(git rev-parse --show-toplevel)"
REPO_ROOT="$(dirname "$(git rev-parse --path-format=absolute --git-common-dir)")"
if [[ -f "$WORKTREE_ROOT/.vercel/project.json" ]]; then
  VERCEL_CWD="$WORKTREE_ROOT"
elif [[ -f "$REPO_ROOT/.vercel/project.json" ]]; then
  VERCEL_CWD="$REPO_ROOT"
else
  echo "Refusing to continue: no linked .vercel/project.json found in '$WORKTREE_ROOT' or '$REPO_ROOT'." >&2
  exit 1
fi

SCRATCH_FILE="$WORKTREE_ROOT/.scratch-preview-env"
cleanup() {
  rm -f "$SCRATCH_FILE"
  unset SUPABASE_SECRET_KEY SUPABASE_PUBLISHABLE_KEY || true
}
trap cleanup EXIT

PROJECT_REF="${EXPECTED_HOST%%.*}"
echo "Copy the \"secret\" key from https://supabase.com/dashboard/project/${PROJECT_REF}/settings/api-keys under the \"Publishable and secret API keys\" tab (copy it, do not paste it into chat)."

read -r -s -p "Paste SUPABASE_SECRET_KEY for test project wmagphohfsbjolssqctf (input hidden), then press Enter: " SUPABASE_SECRET_KEY
echo
if [[ -z "$SUPABASE_SECRET_KEY" || "$SUPABASE_SECRET_KEY" =~ [[:space:]] ]]; then
  echo "Aborted: SUPABASE_SECRET_KEY is empty or contains whitespace." >&2
  exit 1
fi

read -r -s -p "Paste SUPABASE_PUBLISHABLE_KEY for test project wmagphohfsbjolssqctf (input hidden), then press Enter: " SUPABASE_PUBLISHABLE_KEY
echo
if [[ -z "$SUPABASE_PUBLISHABLE_KEY" || "$SUPABASE_PUBLISHABLE_KEY" =~ [[:space:]] ]]; then
  echo "Aborted: SUPABASE_PUBLISHABLE_KEY is empty or contains whitespace." >&2
  exit 1
fi

EXISTING_BRANCH_VARS="$(vercel --cwd "$VERCEL_CWD" --no-color env ls --environment preview --git-branch "$BRANCH")"

upsert_preview_var() {
  local var_name="$1"
  local sensitivity_flag="$2"
  local value_var="$3"

  if printf '%s\n' "$EXISTING_BRANCH_VARS" | rg -q "^[[:space:]]*${var_name}[[:space:]].*\(${BRANCH}\)"; then
    vercel --cwd "$VERCEL_CWD" env rm "$var_name" --environment preview --git-branch "$BRANCH" --yes
  fi

  printf '%s' "${!value_var}" | vercel --cwd "$VERCEL_CWD" env add "$var_name" --environment preview --git-branch "$BRANCH" "$sensitivity_flag" --yes
}

# SUPABASE_URL is stored as Config (--no-sensitive) so vercel env pull can verify the host below.
upsert_preview_var "SUPABASE_URL" "--no-sensitive" "SUPABASE_URL_VALUE"
upsert_preview_var "SUPABASE_SECRET_KEY" "--sensitive" "SUPABASE_SECRET_KEY"
upsert_preview_var "SUPABASE_PUBLISHABLE_KEY" "--sensitive" "SUPABASE_PUBLISHABLE_KEY"
unset SUPABASE_SECRET_KEY SUPABASE_PUBLISHABLE_KEY

echo "Preview environment variable names:"
vercel --cwd "$VERCEL_CWD" --no-color env ls --environment preview | awk '
  !header && $1 == "name" && $2 == "value" { header = 1; next }
  header && $1 ~ /^[A-Za-z_][A-Za-z0-9_]*$/ { print $1 }
'

rm -f "$SCRATCH_FILE"
vercel --cwd "$VERCEL_CWD" env pull "$SCRATCH_FILE" --environment preview --git-branch "$BRANCH" --yes >/dev/null
RAW_SUPABASE_URL="$(rg -N '^SUPABASE_URL=' "$SCRATCH_FILE" | head -n 1 | cut -d= -f2- || true)"
rm -f "$SCRATCH_FILE"

RAW_SUPABASE_URL="${RAW_SUPABASE_URL%$'\r'}"
RAW_SUPABASE_URL="${RAW_SUPABASE_URL#\"}"
RAW_SUPABASE_URL="${RAW_SUPABASE_URL%\"}"
RAW_SUPABASE_URL="${RAW_SUPABASE_URL#\'}"
RAW_SUPABASE_URL="${RAW_SUPABASE_URL%\'}"

if [[ "$RAW_SUPABASE_URL" =~ ^https?://([^/:]+) ]]; then
  PULLED_HOST="${BASH_REMATCH[1]}"
else
  PULLED_HOST="${RAW_SUPABASE_URL:-<missing>}"
fi

echo "PREVIEW DB HOST: $PULLED_HOST"
if [[ "$PULLED_HOST" != "$EXPECTED_HOST" ]]; then
  echo "Refusing to continue: Preview SUPABASE_URL host is '$PULLED_HOST', expected '$EXPECTED_HOST'." >&2
  exit 1
fi
