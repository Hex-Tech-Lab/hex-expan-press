#!/usr/bin/env bash
# Sets the Polar SANDBOX access token on the Vercel preview environment for one branch.
# Run it yourself in a terminal. The key is typed at a hidden prompt: it is never printed,
# never written to a file, and never passed on the command line.
#
# Usage: bash scripts/ops/set_polar_sandbox_env.sh [branch]
#   branch defaults to fix/email-streams-registry
set -euo pipefail

BRANCH="${1:-fix/email-streams-registry}"
NAME="POLAR_ACCESS_TOKEN"

# The Vercel project link (web/.vercel/project.json) lives in the main checkout, not in worktrees.
# git's common dir points at the main repository from any worktree.
MAIN_REPO="$(dirname "$(git -C "$(dirname "$0")" rev-parse --path-format=absolute --git-common-dir)")"
cd "${MAIN_REPO}/web"
if [ ! -f .vercel/project.json ]; then
  echo "No Vercel link at ${MAIN_REPO}/web/.vercel/project.json. Nothing changed."
  exit 1
fi

read -r -s -p "Paste the Polar SANDBOX access token (input hidden): " KEY
echo
if [ -z "${KEY}" ]; then
  echo "No key entered. Nothing changed."
  exit 1
fi

# Remove any stale value first. A missing value is the normal first run, so a failed removal is reported, not fatal.
if ! vercel env rm "${NAME}" preview "${BRANCH}" --yes; then
  echo "No existing ${NAME} removed for ${BRANCH} (none existed, or the removal failed; see the output above)."
fi

# Pipe the value on stdin so it never appears in argv or the shell history. Output stays visible: errors must show.
if ! printf '%s' "${KEY}" | vercel env add "${NAME}" --environment preview --git-branch "${BRANCH}" --sensitive --force --yes; then
  unset KEY
  echo "Adding ${NAME} failed. Nothing confirmed. See the Vercel output above."
  exit 1
fi
unset KEY

# This check confirms the variable name is listed on preview. It does not prove the branch scope; verify that in the dashboard.
if vercel env ls preview | rg -q "${NAME}"; then
  echo "${NAME} is listed on preview. The value is hidden, as expected. Branch scope not verified by this check."
  echo "Next: push or redeploy the branch so the new deployment reads it."
else
  echo "Could not confirm ${NAME} in the preview environment. Check the Vercel output above."
  exit 1
fi
