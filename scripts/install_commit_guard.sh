#!/usr/bin/env bash
# T37-W1c: prints (default) or installs (--install) a pre-commit hook that runs
# scripts/commit_guard.py on staged changes across main checkouts and linked worktrees.
set -euo pipefail
# An inherited GIT_DIR or similar would make every lookup below answer for that repository, whatever path it is given.
# shellcheck disable=SC2046
unset $(git rev-parse --local-env-vars)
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
# Validate that a candidate path is a real checkout of this repository that holds the fallback guard. Under
# --separate-git-dir, git worktree list can name the git metadata directory, and a stale entry can name a path
# that now belongs to another repository.
is_valid_checkout() {
  local wt="$1"
  [ -n "$wt" ] || return 1
  [[ "$wt" != *$'\n'* ]] || return 1
  [ -d "$wt" ] || return 1
  [ -f "$wt/scripts/commit_guard.py" ] || return 1
  local toplevel common
  toplevel="$(git -C "$wt" rev-parse --show-toplevel 2>/dev/null || true)"
  [ -n "$toplevel" ] && [ "$(cd "$wt" && pwd -P)" = "$(cd "$toplevel" && pwd -P)" ] || return 1
  common="$(git -C "$wt" rev-parse --path-format=absolute --git-common-dir 2>/dev/null || true)"
  [ -d "$common" ] && [ "$(cd "$common" && pwd -P)" = "$(cd "$COMMON_DIR" && pwd -P)" ]
}

# Paths are read NUL-delimited, so a line break in one cannot name another directory. Order: the main worktree,
# then the installing checkout, then the other worktrees, which may be removed later.
WT_LIST="$(mktemp)"
if ! git -C "$TOP" worktree list --porcelain -z >"$WT_LIST"; then
  rm -f "$WT_LIST"
  echo "install_commit_guard: git worktree list failed for $TOP" >&2
  exit 1
fi
CANDIDATES=()
while IFS= read -r -d '' field; do
  [[ "$field" = "worktree "* ]] || continue
  CANDIDATES+=("${field#worktree }")
  [ "${#CANDIDATES[@]}" -ne 1 ] || CANDIDATES+=("$TOP")
done <"$WT_LIST"
rm -f "$WT_LIST"
FALLBACK_REPO=""
for wt in "${CANDIDATES[@]}"; do
  if is_valid_checkout "$wt"; then
    FALLBACK_REPO="$wt"
    break
  fi
done
if [ -z "$FALLBACK_REPO" ]; then
  echo "install_commit_guard: cannot resolve the main worktree for $TOP" >&2
  exit 1
fi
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
  # Refuse symlinks explicitly so we never overwrite a link or follow it to another file.
  if [ -L "$HOOK" ]; then
    echo "install_commit_guard: '$HOOK' is a symlink; refusing to overwrite it. Move it away, or call scripts/commit_guard.py from it." >&2
    exit 1
  fi
  # Another tool's hook is not ours to replace: compare the first two lines against BODY.
  is_our_hook() {
    [ -f "$1" ] || return 1
    local expected actual
    expected="$(printf '%s\n' "$BODY" | sed -n '1,2p')"
    actual="$(sed -n '1,2p' "$1")"
    [ "$actual" = "$expected" ]
  }
  if [ -e "$HOOK" ] && ! is_our_hook "$HOOK"; then
    echo "install_commit_guard: '$HOOK' exists and is not this guard; refusing to overwrite it. Move it away, or call scripts/commit_guard.py from it." >&2
    exit 1
  fi
  mkdir -p "$(dirname "$HOOK")"
  # Written beside the hook and renamed into place, so a failed write leaves the installed hook as it was.
  NEW_HOOK="$(mktemp "$HOOK.XXXXXX")"
  KEPT=""
  # The trap never names the kept copy: a signal after the rename would delete the only copy of the old hook.
  trap 'rm -f "$NEW_HOOK"' EXIT
  printf '%s\n' "$BODY" > "$NEW_HOOK"
  chmod 755 "$NEW_HOOK"
  # Our own hook may be an older version or carry lines someone added: keep a copy of anything that differs.
  if [ -e "$HOOK" ] && ! cmp -s "$HOOK" "$NEW_HOOK"; then
    KEPT="$(mktemp "$HOOK.replaced.XXXXXX")"
    if ! cp -p "$HOOK" "$KEPT"; then
      rm -f "$KEPT"
      exit 1
    fi
  fi
  if ! mv -f "$NEW_HOOK" "$HOOK"; then
    [ -z "$KEPT" ] || rm -f "$KEPT"
    exit 1
  fi
  if [ -n "$KEPT" ]; then
    echo "install_commit_guard: the hook that was there differed; kept a copy at $KEPT" >&2
  fi
  echo "installed: $HOOK"
else
  printf '%s\n' "$BODY"
  echo "# (dry run — pass --install to write $HOOK)" >&2
fi
