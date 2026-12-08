#!/usr/bin/env bash
# Sets the Supabase TEST project env vars (SUPABASE_URL, SUPABASE_SECRET_KEY, SUPABASE_PUBLISHABLE_KEY)
# into the Vercel Preview environment for the git branch named in BRANCH below.
# Secrets are typed at hidden prompts and piped via stdin to Vercel CLI, never passed as CLI arguments or echoed.
# Run in your own terminal:
#   ! ./scripts/set-supabase-test-preview-env.sh
#
# Test/sandbox project only (see EXPECTED_HOST below). Never enter production keys or point at production.
set -euo pipefail

# Registry gap: these two values belong in the central settings registry (payments/src/settings_registry.ts).
# Proposed keys: tooling.supabase_test_preview.branch and tooling.supabase_test_preview.expected_host.
# No such key exists yet, and bash cannot read the TypeScript registry, so they stay pinned here until a
# registry bridge exists. Change them in one place only.
BRANCH="feat/whop-sandbox-clean"
EXPECTED_HOST="wmagphohfsbjolssqctf.supabase.co"
SUPABASE_URL_VALUE="https://${EXPECTED_HOST}"
PROJECT_REF="${EXPECTED_HOST%%.*}"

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

# Host of an https/http URL, or '<missing>' when the value is empty or not a URL.
url_host() {
  local raw="$1"
  if [[ "$raw" =~ ^https?://([^/:]+) ]]; then
    printf '%s' "${BASH_REMATCH[1]}"
  else
    printf '%s' "${raw:-<missing>}"
  fi
}

# Aborts unless the host equals EXPECTED_HOST. $2 names the stage for the error message.
require_expected_host() {
  local host="$1"
  local stage="$2"
  if [[ "$host" != "$EXPECTED_HOST" ]]; then
    echo "Refusing to continue ($stage): SUPABASE_URL host is '$host', expected '$EXPECTED_HOST'." >&2
    exit 1
  fi
}

echo "Copy the \"secret\" key from https://supabase.com/dashboard/project/${PROJECT_REF}/settings/api-keys under the \"Publishable and secret API keys\" tab (copy it, do not paste it into chat)."

read -r -s -p "Paste SUPABASE_SECRET_KEY for test project ${PROJECT_REF} (input hidden), then press Enter: " SUPABASE_SECRET_KEY
echo
if [[ -z "$SUPABASE_SECRET_KEY" || "$SUPABASE_SECRET_KEY" =~ [[:space:]] ]]; then
  echo "Aborted: SUPABASE_SECRET_KEY is empty or contains whitespace." >&2
  exit 1
fi

read -r -s -p "Paste SUPABASE_PUBLISHABLE_KEY for test project ${PROJECT_REF} (input hidden), then press Enter: " SUPABASE_PUBLISHABLE_KEY
echo
if [[ -z "$SUPABASE_PUBLISHABLE_KEY" || "$SUPABASE_PUBLISHABLE_KEY" =~ [[:space:]] ]]; then
  echo "Aborted: SUPABASE_PUBLISHABLE_KEY is empty or contains whitespace." >&2
  exit 1
fi

# Pre-write check: the pinned host must be a well-formed Supabase project host (20 lowercase project-ref characters).
# This catches a typo in the constant before anything is written. Nothing has been changed yet.
if [[ ! "$EXPECTED_HOST" =~ ^[a-z0-9]{20}\.supabase\.co$ ]]; then
  echo "Refusing to continue (before any write): EXPECTED_HOST '$EXPECTED_HOST' is not a Supabase project host." >&2
  exit 1
fi
require_expected_host "$(url_host "$SUPABASE_URL_VALUE")" "before any write"

EXISTING_BRANCH_VARS="$(vercel --cwd "$VERCEL_CWD" --no-color env ls --environment preview --git-branch "$BRANCH")"

upsert_preview_var() {
  local var_name="$1"
  local sensitivity_flag="$2"
  local value_var="$3"
  local force_args=()

  # When the branch variable already exists, --force makes the add overwrite it. No remove step runs, so the
  # variable is never deleted first and a failed add cannot leave it missing.
  if printf '%s\n' "$EXISTING_BRANCH_VARS" | rg -q "^[[:space:]]*${var_name}[[:space:]].*\(${BRANCH}\)"; then
    force_args=(--force)
  fi

  printf '%s' "${!value_var}" | vercel --cwd "$VERCEL_CWD" env add "$var_name" --environment preview --git-branch "$BRANCH" "$sensitivity_flag" --yes ${force_args[@]+"${force_args[@]}"}
}

# Read-back host check: vercel env pull shows the stored SUPABASE_URL. It runs straight after the URL write and
# before any key is written, so a mismatch stops the script with no key changed.
verify_stored_url_host() {
  local raw_url
  rm -f "$SCRATCH_FILE"
  vercel --cwd "$VERCEL_CWD" env pull "$SCRATCH_FILE" --environment preview --git-branch "$BRANCH" --yes >/dev/null
  raw_url="$(rg -N '^SUPABASE_URL=' "$SCRATCH_FILE" | head -n 1 | cut -d= -f2- || true)"
  rm -f "$SCRATCH_FILE"

  raw_url="${raw_url%$'\r'}"
  raw_url="${raw_url#\"}"
  raw_url="${raw_url%\"}"
  raw_url="${raw_url#\'}"
  raw_url="${raw_url%\'}"

  local pulled_host
  pulled_host="$(url_host "$raw_url")"
  echo "PREVIEW DB HOST: $pulled_host"
  if [[ "$pulled_host" != "$EXPECTED_HOST" ]]; then
    echo "The Preview SUPABASE_URL was already written and now reads as host '$pulled_host'. No key was written." >&2
    echo "Correct it before retrying, for example: printf '%s' 'https://$EXPECTED_HOST' | vercel env update SUPABASE_URL --environment preview --git-branch $BRANCH --type config --yes" >&2
  fi
  require_expected_host "$pulled_host" "read-back after the SUPABASE_URL write"
}

# SUPABASE_URL is stored as Config (--no-sensitive) so vercel env pull can verify the host.
upsert_preview_var "SUPABASE_URL" "--no-sensitive" "SUPABASE_URL_VALUE"
verify_stored_url_host
upsert_preview_var "SUPABASE_SECRET_KEY" "--sensitive" "SUPABASE_SECRET_KEY"
upsert_preview_var "SUPABASE_PUBLISHABLE_KEY" "--sensitive" "SUPABASE_PUBLISHABLE_KEY"
unset SUPABASE_SECRET_KEY SUPABASE_PUBLISHABLE_KEY

echo "Preview environment variable names:"
vercel --cwd "$VERCEL_CWD" --no-color env ls --environment preview | awk '
  !header && $1 == "name" && $2 == "value" { header = 1; next }
  header && $1 ~ /^[A-Za-z_][A-Za-z0-9_]*$/ { print $1 }
'
