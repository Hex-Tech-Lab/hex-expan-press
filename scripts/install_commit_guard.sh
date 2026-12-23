#!/usr/bin/env bash
# T37-W1c: prints (default) or installs (--install) a pre-commit hook that runs
# scripts/commit_guard.py on staged changes across main checkouts and linked worktrees.
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
LOCAL_REPO="$(cd "$SCRIPT_DIR/.." && pwd)"

# git_value <what> <git args...>: the value is the command's stdout only, returned in VALUE.
# Its stderr is kept apart and shown only when the command fails, so a warning printed on a
# successful call can never become part of a path. A failed lookup stops the installer with the reason.
git_value() {
  local what="$1"
  shift
  local errfile
  errfile="$(mktemp)"
  if VALUE="$("$@" 2>"$errfile")"; then
    rm -f "$errfile"
    return 0
  fi
  echo "install_commit_guard: $what: $(cat "$errfile")" >&2
  rm -f "$errfile"
  exit 1
}

git_value "$LOCAL_REPO is not inside a git worktree" git -C "$LOCAL_REPO" rev-parse --show-toplevel
TOP="$VALUE"
git_value "cannot resolve the git common dir for $TOP" git -C "$TOP" rev-parse --path-format=absolute --git-common-dir
COMMON_DIR="$VALUE"
# The hook compares against this path, so it must name a real directory. Anything else is refused.
if [ ! -d "$COMMON_DIR" ]; then
  echo "install_commit_guard: the git common dir '$COMMON_DIR' is not an existing directory; refusing to install" >&2
  exit 1
fi
# The checkout root is the main worktree, read from git. The parent of the common dir is
# only right for the standard layout, not for an external git dir (PR #165 F3).
git_value "git worktree list failed for $TOP" git -C "$TOP" worktree list --porcelain
WT_LIST="$VALUE"
MAIN_WT="$(printf '%s\n' "$WT_LIST" | sed -n 's/^worktree //p' | sed -n '1p')"
# The line above cuts a path at a line break. A result that is not a directory is refused; a cut path that
# happens to name another directory is not detected.
if [ -z "$MAIN_WT" ] || [ ! -d "$MAIN_WT" ]; then
  echo "install_commit_guard: cannot resolve the main worktree for $TOP" >&2
  exit 1
fi
FALLBACK_REPO="$MAIN_WT"
INSTALL_COMMON="$COMMON_DIR"
# Paths are embedded in the generated hook with %q, so an apostrophe or space in a
# path cannot break the hook's quoting.
QINSTALL="$(printf '%q' "$INSTALL_COMMON")"
QFALLBACK="$(printf '%q' "$FALLBACK_REPO")"

CORE_HP="$(git -C "$TOP" config --get core.hooksPath 2>/dev/null || true)"
if [ -n "$CORE_HP" ]; then
  [[ "$CORE_HP" = /* ]] || CORE_HP="$TOP/$CORE_HP"
  if [ ! -d "$CORE_HP" ]; then
    echo "WARNING: core.hooksPath points to missing directory '$CORE_HP' (git ignores .git/hooks while this is set)." >&2
  fi
fi

# No guessed path: if git cannot resolve the hook path, stop with the reason.
git_value "cannot resolve the hook path for $TOP" git -C "$TOP" rev-parse --git-path hooks/pre-commit
HOOK="$VALUE"
[[ "$HOOK" = /* ]] || HOOK="$TOP/$HOOK"

BODY="#!/usr/bin/env bash
# T37-W1c commit guard (I8+I9). Blocks staged secrets / business-sensitive text / forbidden paths.
RUNTIME_COMMON=\"\$(git rev-parse --path-format=absolute --git-common-dir 2>/dev/null || true)\"
if [ -z \"\$RUNTIME_COMMON\" ]; then echo 'commit guard: cannot resolve the git common dir; blocking the commit' >&2; exit 1; fi
if [ \"\$RUNTIME_COMMON\" != $QINSTALL ]; then echo 'commit guard: skipped, this hook belongs to another git dir' >&2; exit 0; fi
TOP=\"\$(git rev-parse --show-toplevel 2>/dev/null || printf '%s' $QFALLBACK)\"
GUARD=\"\$TOP/scripts/commit_guard.py\"
[ -f \"\$GUARD\" ] || GUARD=$QFALLBACK/scripts/commit_guard.py
python3 \"\$GUARD\" \"\$@\" || exit 1
"
if [ "${1:-}" = "--install" ]; then
  mkdir -p "$(dirname "$HOOK")"
  printf '%s\n' "$BODY" > "$HOOK"
  chmod +x "$HOOK"
  echo "installed: $HOOK"
else
  printf '%s\n' "$BODY"
  echo "# (dry run — pass --install to write $HOOK)" >&2
fi
