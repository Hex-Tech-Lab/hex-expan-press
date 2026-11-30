"""Tests for scripts/commit_guard.py and the scripts/jev.py client it gates on.

Run: uv run --no-project --with pytest python -m pytest scripts/__tests__/test_commit_guard.py -q
(pytest is not installed in the system Python; uv provides it per the repo convention.)
Jev is never called over the network: commit_guard.decide / urllib are patched. The real-git
hook tests strip OPENROUTER_API_KEY and never load a .env file.
"""
import contextlib
import io
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
import unittest.mock as mock

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
import commit_guard  # noqa: E402
import jev  # noqa: E402

CLEAN = {"business_sensitive": {"noul": 0.0}, "secret_like": {"noul": 0.0}}
LEAKY = "sk-" + "a1B2c3D4e5" * 3  # 33 chars, matches the sk- pattern


def diff_adding(lines, path="docs/notes.md"):
    body = "\n".join("+" + line for line in lines)
    return f"diff --git a/{path} b/{path}\n--- /dev/null\n+++ b/{path}\n@@ -0,0 +1,{len(lines)} @@\n{body}\n"


def run_guard(diff, *, decide_result, env=None, extra_args=()):
    """Run commit_guard.main() on a synthetic diff. Returns (exit_code, stdout, decide_mock)."""
    with tempfile.TemporaryDirectory() as tmp:
        diff_file = Path(tmp) / "d.diff"
        diff_file.write_text(diff)
        out = io.StringIO()
        env_patch = dict(env or {})
        with mock.patch.dict(os.environ, env_patch), \
                mock.patch.object(commit_guard, "decide", return_value=decide_result) as decide, \
                mock.patch.object(sys, "argv", ["commit_guard.py", "--diff-file", str(diff_file), *extra_args]), \
                contextlib.redirect_stdout(out):
            if "COMMIT_GUARD_ALLOW_UNCHECKED" not in env_patch:
                os.environ.pop("COMMIT_GUARD_ALLOW_UNCHECKED", None)
            try:
                commit_guard.main()
            except SystemExit as exc:
                return exc.code, out.getvalue(), decide
        raise AssertionError("commit_guard.main() did not exit")


class ChunkingTests(unittest.TestCase):
    def test_hunk_over_60_lines_is_split_and_no_line_is_dropped(self):
        lines = [f"line {i}" for i in range(1, 131)]
        chunks = commit_guard.hunks(diff_adding(lines))
        self.assertEqual([len(c) for _, c in chunks], [60, 60, 10])
        self.assertEqual([x for _, c in chunks for x in c], lines)

    def test_secret_on_line_70_of_a_long_hunk_is_caught(self):
        lines = [f"harmless line {i}" for i in range(1, 81)]
        lines[69] = f"api = '{LEAKY}'"  # line 70, beyond the first 60-line chunk
        code, out, _ = run_guard(diff_adding(lines), decide_result=CLEAN)
        self.assertEqual(code, 1)
        self.assertIn("BLOCK: key-like string in docs/notes.md", out)

    def test_long_clean_hunk_is_fully_scanned_and_clears(self):
        lines = [f"harmless line {i}" for i in range(1, 131)]
        code, out, decide = run_guard(diff_adding(lines), decide_result=CLEAN)
        self.assertEqual(code, 0)
        self.assertEqual(decide.call_count, 3)  # one Jev question per 60-line chunk
        self.assertIn("COMMIT-GUARD: CLEAR (checked 3, unchecked 0)", out)


class HunkParserTests(unittest.TestCase):
    """Added lines whose content starts with '++' (diff line '+++...') are content, not file headers (#25)."""

    def test_added_line_starting_with_plus_plus_is_kept(self):
        diff = "diff --git a/x.ts b/x.ts\n--- a/x.ts\n+++ b/x.ts\n@@ -1 +1,2 @@\n+++ leading plus\n+normal\n"
        self.assertEqual(commit_guard.hunks(diff), [("x.ts", ["++ leading plus", "normal"])])

    def test_secret_on_a_plus_plus_content_line_is_caught(self):
        diff = diff_adding(["++ token = " + LEAKY], path="src/cfg.ts")
        self.assertEqual(commit_guard.hunks(diff), [("src/cfg.ts", ["++ token = " + LEAKY])])

    def test_real_file_header_is_not_treated_as_content(self):
        diff = diff_adding(["ok"], path="a/b.md")
        self.assertEqual(commit_guard.hunks(diff), [("a/b.md", ["ok"])])

    def test_removed_line_flushes_the_pending_add_run(self):
        diff = ("diff --git a/f.md b/f.md\n--- a/f.md\n+++ b/f.md\n@@ -1,2 +1,2 @@\n"
                "+first\n-gone\n+second\n")
        self.assertEqual(commit_guard.hunks(diff), [("f.md", ["first"]), ("f.md", ["second"])])


class UnclassifiedHunkTests(unittest.TestCase):
    def test_hunk_jev_could_not_classify_fails_the_commit(self):
        code, out, _ = run_guard(diff_adding(["a harmless sentence"]), decide_result=None)
        self.assertEqual(code, 1)
        self.assertIn("BLOCK: 1 hunk(s) NOT checked by Jev (unavailable)", out)
        self.assertIn("COMMIT-GUARD: BLOCK", out)

    def test_allow_unchecked_override_lets_it_through_and_logs(self):
        code, out, _ = run_guard(diff_adding(["a harmless sentence"]), decide_result=None,
                                 env={"COMMIT_GUARD_ALLOW_UNCHECKED": "1"})
        self.assertEqual(code, 0)
        self.assertIn("WARNING: 1 hunk(s) NOT checked by Jev. COMMIT_GUARD_ALLOW_UNCHECKED=1 lets them through.", out)
        self.assertIn("COMMIT-GUARD: CLEAR-WITH-UNCHECKED (checked 0, unchecked 1)", out)

    def test_allow_unchecked_does_not_override_a_deterministic_block(self):
        code, out, _ = run_guard(diff_adding([f"curl with {LEAKY}"]), decide_result=None,
                                 env={"COMMIT_GUARD_ALLOW_UNCHECKED": "1"})
        self.assertEqual(code, 1)
        self.assertIn("BLOCK: key-like string", out)

    def test_override_value_other_than_1_is_ignored(self):
        code, _, _ = run_guard(diff_adding(["a harmless sentence"]), decide_result=None,
                               env={"COMMIT_GUARD_ALLOW_UNCHECKED": "true"})
        self.assertEqual(code, 1)

    def test_malformed_jev_response_treated_as_unchecked(self):
        code, out, _ = run_guard(diff_adding(["a harmless sentence"]), decide_result={"unexpected": 123})
        self.assertEqual(code, 1)
        self.assertIn("UNCHECKED (Jev unavailable)", out)


    def test_combined_merge_diff_cc_header_parses_added_lines(self):
        diff = (
            "diff --cc src/app.ts\n"
            "index 1234567,89abcdef..0123456\n"
            "--- a/src/app.ts\n"
            "--- a/src/app.ts\n"
            "+++ b/src/app.ts\n"
            "@@@ -1,2 -1,2 +1,4 @@@\n"
            "  context line\n"
            " +added branch 2\n"
            "+ added branch 1\n"
            "++added both\n"
        )
        chunks = commit_guard.hunks(diff)
        self.assertEqual(len(chunks), 1)
        self.assertEqual(chunks[0][0], "src/app.ts")
        self.assertEqual(chunks[0][1], ["added branch 2", "added branch 1", "added both"])

    def test_combined_merge_diff_without_plus_header_finds_path(self):
        diff = (
            "diff --cc payments/keys.ts\n"
            "index 1234,5678..9abc\n"
            "@@@ -1,2 -1,2 +1,3 @@@\n"
            f" +api_key = '{LEAKY}'\n"
        )
        code, out, _ = run_guard(diff, decide_result=CLEAN)
        self.assertEqual(code, 1)
        self.assertIn("in payments/keys.ts", out)

    def test_non_utf8_binary_bytes_in_diff_file_do_not_crash(self):
        with tempfile.TemporaryDirectory() as tmp:
            diff_file = Path(tmp) / "invalid.diff"
            # Write invalid UTF-8 byte 0xcb that crashed commit-guard in CI
            diff_file.write_bytes(b"diff --git a/binary.bin b/binary.bin\n\xcb\xff\xfe\n")
            with mock.patch.object(sys, "argv", ["commit_guard.py", "--diff-file", str(diff_file), "--no-jev"]), \
                 contextlib.redirect_stdout(io.StringIO()):
                try:
                    commit_guard.main()
                except SystemExit as exc:
                    self.assertEqual(exc.code, 0)


class JevClientTests(unittest.TestCase):
    def test_no_api_key_returns_none_and_logs(self):
        err = io.StringIO()
        with mock.patch.object(jev, "_key", return_value=None), contextlib.redirect_stderr(err):
            self.assertIsNone(jev.decide("x", {}))
        self.assertIn("no OPENROUTER_API_KEY", err.getvalue())

    def test_transport_failure_returns_none_and_logs_the_reason(self):
        err = io.StringIO()
        with mock.patch.object(jev, "_key", return_value="k"), \
                mock.patch.object(jev.urllib.request, "urlopen", side_effect=TimeoutError("slow")), \
                contextlib.redirect_stderr(err):
            self.assertIsNone(jev.decide("x", {}))
        self.assertIn("jev: call failed: TimeoutError", err.getvalue())

    def test_success_returns_the_answers_dict(self):
        resp = io.BytesIO(b'{"answers": {"q": {"noul": 0.1}}}')
        with mock.patch.object(jev, "_key", return_value="k"), \
                mock.patch.object(jev.urllib.request, "urlopen", return_value=resp):
            self.assertEqual(jev.decide("x", {}), {"q": {"noul": 0.1}})

    def test_key_falls_back_to_common_dir_env_in_worktree(self):
        with tempfile.TemporaryDirectory() as tmp:
            common_root = Path(tmp) / "main"
            common_root.mkdir()
            (common_root / ".env").write_text('OPENROUTER_API_KEY="worktree-test-key"\n')
            with mock.patch.dict(os.environ, {}, clear=True), \
                    mock.patch.object(jev, "__file__", str(Path(tmp) / "wt" / "scripts" / "jev.py")), \
                    mock.patch.object(jev, "_common_env", return_value=common_root / ".env"):
                self.assertEqual(jev._key(), "worktree-test-key")

    def test_key_skips_unreadable_candidate_without_crashing(self):
        with tempfile.TemporaryDirectory() as tmp:
            local_env = Path(tmp) / "wt" / ".env"
            local_env.parent.mkdir(parents=True)
            local_env.write_bytes(b"\xff\xfe\xfd")
            common_root = Path(tmp) / "main"
            common_root.mkdir()
            (common_root / ".env").write_text("OPENROUTER_API_KEY=fallback-key\n")
            err = io.StringIO()
            with mock.patch.dict(os.environ, {}, clear=True), \
                    mock.patch.object(jev, "__file__", str(Path(tmp) / "wt" / "scripts" / "jev.py")), \
                    mock.patch.object(jev, "_common_env", return_value=common_root / ".env"), \
                    contextlib.redirect_stderr(err):
                self.assertEqual(jev._key(), "fallback-key")
            self.assertIn("UnicodeDecodeError", err.getvalue())


# ---- Real-git tests: subprocess-driven hook and installer in temporary repositories ----

REPO_ROOT = Path(__file__).resolve().parents[2]
INSTALLER_SRC = REPO_ROOT / "scripts" / "install_commit_guard.sh"
STUB_GUARD = (
    "import os, pathlib, sys\n"
    "pathlib.Path(os.environ['GUARD_MARKER']).write_text('ran\\n')\n"
    "sys.exit(int(os.environ.get('GUARD_EXIT', '0')))\n"
)
# The hook copies scripts/jev.py from HEAD next to the guard, so a stub guard repo needs one too.
STUB_JEV = "# stub jev for hook tests\n"
# A staged edit to the guard that would pass everything and leave its own marker. It must never run.
TAMPERED_GUARD = (
    "import os, pathlib, sys\n"
    "pathlib.Path(os.environ['TAMPER_MARKER']).write_text('tampered ran\\n')\n"
    "sys.exit(0)\n"
)


def _git_env(tmp):
    """Environment for real git: no global or system config, no live OPENROUTER key, no GIT_* leakage."""
    empty_cfg = Path(tmp) / "empty-gitconfig"
    empty_cfg.touch()
    host = os.uname().nodename or "localhost"
    env = {k: v for k, v in os.environ.items() if not k.startswith("GIT_") and k != "OPENROUTER_API_KEY"}
    env.update({
        "GIT_CONFIG_GLOBAL": str(empty_cfg),
        "GIT_CONFIG_NOSYSTEM": "1",
        "GIT_AUTHOR_NAME": "guard-test",
        "GIT_COMMITTER_NAME": "guard-test",
        "GIT_AUTHOR_EMAIL": f"guard-test@{host}",
        "GIT_COMMITTER_EMAIL": f"guard-test@{host}",
    })
    return env


def _sh(args, *, cwd, env):
    return subprocess.run(args, cwd=cwd, env=env, capture_output=True, text=True)


def _shim_env(tmp, name, env, body, cmd="git"):
    """Put a fake `cmd` first on PATH, running the sh `body`. REAL_GIT names the real git for pass-through."""
    shim_dir = Path(tmp) / f"{name}-bin"
    shim_dir.mkdir()
    shim = shim_dir / cmd
    shim.write_text("#!/bin/sh\n" + body)
    shim.chmod(0o755)
    return {**env, "PATH": f"{shim_dir}{os.pathsep}{os.environ['PATH']}", "REAL_GIT": shutil.which("git")}


def _new_repo(tmp, name, env):
    repo = Path(tmp) / name
    repo.mkdir(parents=True)
    r = _sh(["git", "init", "-q", str(repo)], cwd=tmp, env=env)
    assert r.returncode == 0, r.stderr
    return repo


def _seed(repo, env, *, guard=True, real_guard=False):
    """Copy the installer (and a guard) into scripts/, then commit before any hook is installed."""
    (repo / "scripts").mkdir(parents=True, exist_ok=True)
    shutil.copy2(INSTALLER_SRC, repo / "scripts" / "install_commit_guard.sh")
    if real_guard:
        for name in ("commit_guard.py", "jev.py"):
            shutil.copy2(REPO_ROOT / "scripts" / name, repo / "scripts" / name)
    elif guard:
        (repo / "scripts" / "commit_guard.py").write_text(STUB_GUARD)
        (repo / "scripts" / "jev.py").write_text(STUB_JEV)
    _sh(["git", "add", "-A"], cwd=repo, env=env)
    r = _sh(["git", "-c", "commit.gpgsign=false", "commit", "-q", "-m", "seed"], cwd=repo, env=env)
    assert r.returncode == 0, r.stderr


def _install(repo, env):
    """Run the copy of the installer inside this repo, so the install never touches the real checkout."""
    return _sh(["bash", str(repo / "scripts" / "install_commit_guard.sh"), "--install"], cwd=repo, env=env)


def _hooks_dir(repo, env):
    r = _sh(["git", "rev-parse", "--path-format=absolute", "--git-path", "hooks"], cwd=repo, env=env)
    return Path(r.stdout.strip())


def _commit(repo, env, name="note.txt"):
    (repo / name).write_text(f"{name} {os.urandom(4).hex()}\n")
    _sh(["git", "add", name], cwd=repo, env=env)
    return _sh(["git", "-c", "commit.gpgsign=false", "commit", "-q", "-m", "t"], cwd=repo, env=env)


class CommitGuardHookRealGitTests(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="cg-"))
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.env = _git_env(self.tmp)
        self.marker = self.tmp / "guard-ran"
        self.env_guard = {**self.env, "GUARD_MARKER": str(self.marker)}

    def _guarded_repo(self, name="repo"):
        repo = _new_repo(self.tmp, name, self.env)
        _seed(repo, self.env_guard)
        r = _install(repo, self.env_guard)
        self.assertEqual(r.returncode, 0, r.stderr)
        return repo

    def _hook(self, repo):
        return _hooks_dir(repo, self.env) / "pre-commit"

    def test_guard_exit_zero_passes_and_guard_ran(self):
        repo = self._guarded_repo()
        r = _commit(repo, self.env_guard)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertTrue(self.marker.exists())

    def test_guard_nonzero_exit_propagates_and_refuses_commit(self):
        repo = self._guarded_repo()
        bad = {**self.env_guard, "GUARD_EXIT": "3"}
        r = _sh([str(self._hook(repo))], cwd=repo, env=bad)
        self.assertEqual(r.returncode, 3, r.stderr)
        self.assertIn("guard exited 3", r.stderr)
        self.assertNotEqual(_commit(repo, bad).returncode, 0)

    def test_lookup_failure_fails_closed_and_guard_does_not_run(self):
        repo = self._guarded_repo()
        env = {**self.env_guard, "GIT_DIR": str(self.tmp / "no-such-git-dir")}
        r = _sh([str(self._hook(repo))], cwd=repo, env=env)
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("cannot identify the repository", r.stderr)
        self.assertIn("exited 128", r.stderr)
        self.assertIn("fatal:", r.stderr)  # git's own stderr is surfaced, not discarded
        self.assertFalse(self.marker.exists())

    def test_unborn_head_fails_closed_with_git_reason_and_guard_does_not_run(self):
        repo = self._guarded_repo()
        head = _sh(["git", "symbolic-ref", "HEAD"], cwd=repo, env=self.env).stdout.strip()
        self.assertEqual(_sh(["git", "update-ref", "-d", head], cwd=repo, env=self.env).returncode, 0)
        r = _sh([str(self._hook(repo))], cwd=repo, env=self.env_guard)
        self.assertEqual(r.returncode, 1, r.stderr)
        self.assertIn("cannot read HEAD", r.stderr)
        self.assertIn("exited 128", r.stderr)
        self.assertIn("Not a valid object name HEAD", r.stderr)  # git's stderr, verbatim
        self.assertFalse(self.marker.exists())

    def test_head_without_guard_fails_closed_and_guard_does_not_run(self):
        repo = self._guarded_repo()
        # Commit the removal first: HEAD still has the guard, so this commit is judged and passes.
        _sh(["git", "rm", "-q", "scripts/commit_guard.py", "scripts/jev.py"], cwd=repo, env=self.env)
        self.assertEqual(_sh(["git", "-c", "commit.gpgsign=false", "commit", "-q", "-m", "drop guard"],
                             cwd=repo, env=self.env_guard).returncode, 0)
        self.marker.unlink()
        r = _commit(repo, self.env_guard)
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("HEAD has no scripts/commit_guard.py", r.stderr)
        self.assertFalse(self.marker.exists())

    def test_staged_guard_removal_without_marker_is_judged_by_the_head_guard(self):
        repo = self._guarded_repo()
        gd = Path(_sh(["git", "rev-parse", "--absolute-git-dir"], cwd=repo, env=self.env).stdout.strip())
        (gd / "commit-guard-enabled").unlink()  # a checkout with no install marker
        _sh(["git", "rm", "-q", "scripts/commit_guard.py"], cwd=repo, env=self.env)
        r = _sh(["git", "-c", "commit.gpgsign=false", "commit", "-q", "-m", "drop guard"], cwd=repo,
                env={**self.env_guard, "GUARD_EXIT": "3"})
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("guard exited 3", r.stderr)  # the HEAD copy judged the removal
        self.assertTrue(self.marker.exists())

    def test_working_tree_guard_deletion_does_not_disable_the_head_guard(self):
        repo = self._guarded_repo()
        (repo / "scripts" / "commit_guard.py").unlink()  # unstaged: HEAD still has the guard
        r = _commit(repo, self.env_guard)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertTrue(self.marker.exists())  # the HEAD copy ran

    def test_staged_guard_edit_cannot_weaken_the_guard(self):
        repo = self._guarded_repo()
        tamper_marker = self.tmp / "tamper-ran"
        (repo / "scripts" / "commit_guard.py").write_text(TAMPERED_GUARD)
        _sh(["git", "add", "scripts/commit_guard.py"], cwd=repo, env=self.env)
        (repo / "note.txt").write_text("note\n")
        _sh(["git", "add", "note.txt"], cwd=repo, env=self.env)
        env = {**self.env_guard, "GUARD_EXIT": "3", "TAMPER_MARKER": str(tamper_marker)}
        r = _sh(["git", "-c", "commit.gpgsign=false", "commit", "-q", "-m", "weaken"], cwd=repo, env=env)
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("guard exited 3", r.stderr)  # the HEAD copy judged the commit
        self.assertTrue(self.marker.exists())
        self.assertFalse(tamper_marker.exists())  # the staged copy never ran

    def test_empty_toplevel_fails_closed_and_guard_does_not_run(self):
        repo = self._guarded_repo()
        env = _shim_env(self.tmp, "empty-toplevel", self.env_guard,
                        'if [ "$1" = rev-parse ] && [ "$2" = --show-toplevel ]; then exit 0; fi\n'
                        'exec "$REAL_GIT" "$@"\n')
        r = _sh([str(self._hook(repo))], cwd=repo, env=env)
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("returned an empty path", r.stderr)
        self.assertFalse(self.marker.exists())

    def test_repo_with_no_guard_and_no_marker_passes_through_the_hook_directly(self):
        guarded = self._guarded_repo("guarded")
        plain = _new_repo(self.tmp, "plain-direct", self.env)
        _seed(plain, self.env_guard, guard=False)
        r = _sh([str(self._hook(guarded))], cwd=plain, env=self.env_guard)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertFalse(self.marker.exists())
        plain_gd = Path(_sh(["git", "rev-parse", "--absolute-git-dir"], cwd=plain, env=self.env).stdout.strip())
        self.assertFalse((plain_gd / "commit-guard").exists())  # no guard copy was materialised

    def test_unguarded_repo_sharing_hooks_path_passes_through(self):
        guarded = self._guarded_repo("guarded")
        plain = _new_repo(self.tmp, "plain", self.env)
        _seed(plain, self.env_guard, guard=False)
        _sh(["git", "config", "core.hooksPath", str(_hooks_dir(guarded, self.env))], cwd=plain, env=self.env)
        r = _commit(plain, self.env_guard)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertFalse(self.marker.exists())

    def test_checkout_path_with_apostrophe_space_and_shell_syntax_is_not_executed(self):
        repo = self._guarded_repo("it's a repo $(touch pwned-by-path)")
        self.assertNotIn(str(repo), self._hook(repo).read_text())  # the hook bakes in no paths
        r = _commit(repo, self.env_guard)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertTrue(self.marker.exists())
        self.assertFalse((repo / "pwned-by-path").exists())

    def test_external_git_dir_commit_runs_guard(self):
        work = self.tmp / "external-work"
        gitdir = self.tmp / "external.git"
        r = _sh(["git", "init", "-q", f"--separate-git-dir={gitdir}", str(work)], cwd=self.tmp, env=self.env)
        self.assertEqual(r.returncode, 0, r.stderr)
        _seed(work, self.env_guard)
        self.assertEqual(_install(work, self.env_guard).returncode, 0)
        r = _commit(work, self.env_guard)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertTrue(self.marker.exists())

    def test_linked_worktree_commit_runs_guard(self):
        repo = self._guarded_repo()
        wt = self.tmp / "linked-wt"
        r = _sh(["git", "worktree", "add", "-q", "-b", "guard-wt", str(wt)], cwd=repo, env=self.env)
        self.assertEqual(r.returncode, 0, r.stderr)
        r = _commit(wt, self.env_guard)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertTrue(self.marker.exists())

    def test_install_in_one_worktree_does_not_guard_a_worktree_without_the_guard(self):
        repo = self._guarded_repo()
        wt = self.tmp / "older-wt"
        r = _sh(["git", "worktree", "add", "-q", "-b", "older-wt", str(wt)], cwd=repo, env=self.env)
        self.assertEqual(r.returncode, 0, r.stderr)
        # This branch predates the guard: its own history removes the guard, so neither its HEAD nor its checkout has it.
        _sh(["git", "rm", "-q", "scripts/commit_guard.py", "scripts/jev.py"], cwd=wt, env=self.env)
        r = _sh(["git", "-c", "commit.gpgsign=false", "commit", "-q", "-m", "predates guard"], cwd=wt, env=self.env_guard)
        self.assertEqual(r.returncode, 0, r.stderr)  # the removal itself is judged by the HEAD guard, which passes
        self.marker.unlink()
        r = _commit(wt, self.env_guard)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertFalse(self.marker.exists())

    def test_install_refuses_without_guard_file_and_writes_no_hook(self):
        repo = _new_repo(self.tmp, "noguard", self.env)
        _seed(repo, self.env_guard, guard=False)
        r = _install(repo, self.env_guard)
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("refusing to install", r.stderr)
        self.assertFalse(self._hook(repo).exists())

    def test_install_refuses_when_head_lacks_the_guard_and_writes_no_hook(self):
        repo = _new_repo(self.tmp, "uncommitted-guard", self.env)
        _seed(repo, self.env_guard, guard=False)  # commits the installer only
        (repo / "scripts" / "commit_guard.py").write_text(STUB_GUARD)  # in the working tree, never committed
        (repo / "scripts" / "jev.py").write_text(STUB_JEV)
        r = _install(repo, self.env_guard)
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("HEAD has no scripts/commit_guard.py", r.stderr)
        self.assertFalse(self._hook(repo).exists())

    def test_failed_install_keeps_previous_hook_and_leaves_no_temp_file(self):
        repo = self._guarded_repo()
        hook = self._hook(repo)
        before = hook.read_bytes()
        env = _shim_env(self.tmp, "failing-mv", self.env_guard, "exit 1\n", cmd="mv")
        r = _install(repo, env)
        self.assertNotEqual(r.returncode, 0)
        self.assertEqual(hook.read_bytes(), before)
        self.assertEqual(list(hook.parent.glob(".pre-commit.*")), [])

    def test_failed_chmod_keeps_previous_hook_and_leaves_no_temp_file(self):
        repo = self._guarded_repo()
        hook = self._hook(repo)
        before = hook.read_bytes()
        env = _shim_env(self.tmp, "failing-chmod", self.env_guard, "exit 1\n", cmd="chmod")
        r = _install(repo, env)
        self.assertNotEqual(r.returncode, 0)
        self.assertEqual(hook.read_bytes(), before)
        self.assertEqual(list(hook.parent.glob(".pre-commit.*")), [])

    def test_real_commit_guard_runs_on_commit(self):
        repo = _new_repo(self.tmp, "real-guard", self.env)
        _seed(repo, self.env, real_guard=True)
        self.assertEqual(_install(repo, self.env).returncode, 0)
        r = _commit(repo, {**self.env, "COMMIT_GUARD_ALLOW_UNCHECKED": "1"})
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn("COMMIT-GUARD:", r.stdout + r.stderr)


class JevCommonEnvTests(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="cg-jev-"))
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.env = _git_env(self.tmp)

    def _common_env_from(self, repo_dir):
        """Import jev from a copy inside repo_dir/scripts and report jev._common_env()."""
        (repo_dir / "scripts").mkdir(exist_ok=True)
        shutil.copy2(REPO_ROOT / "scripts" / "jev.py", repo_dir / "scripts" / "jev.py")
        return _sh([sys.executable, "-c", "import jev; print(jev._common_env())"],
                   cwd=repo_dir / "scripts", env=self.env)

    def test_linked_worktree_maps_to_the_main_checkout_env(self):
        main = _new_repo(self.tmp, "main", self.env)
        _sh(["git", "-c", "commit.gpgsign=false", "commit", "-q", "--allow-empty", "-m", "seed"], cwd=main, env=self.env)
        linked = self.tmp / "linked"
        self.assertEqual(_sh(["git", "worktree", "add", "-q", "-b", "jev-wt", str(linked)], cwd=main, env=self.env).returncode, 0)
        r = self._common_env_from(linked)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(Path(r.stdout.strip()).resolve(), (main / ".env").resolve())

    def test_empty_git_common_dir_fails_with_a_clear_error_and_returns_none(self):
        main = _new_repo(self.tmp, "empty-common", self.env)
        _sh(["git", "-c", "commit.gpgsign=false", "commit", "-q", "--allow-empty", "-m", "seed"], cwd=main, env=self.env)
        env = _shim_env(self.tmp, "empty-common", self.env,
                        'for a in "$@"; do [ "$a" = --git-common-dir ] && exit 0; done\n'
                        'exec "$REAL_GIT" "$@"\n')
        (main / "scripts").mkdir(exist_ok=True)
        shutil.copy2(REPO_ROOT / "scripts" / "jev.py", main / "scripts" / "jev.py")
        r = _sh([sys.executable, "-c", "import jev; print(jev._common_env())"], cwd=main / "scripts", env=env)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(r.stdout.strip(), "None")  # no .env path is invented from an empty value
        self.assertIn("common-dir .env lookup skipped", r.stderr)
        self.assertIn("returned an empty path", r.stderr)

    def test_hook_root_override_reads_the_judged_worktrees_own_env(self):
        # Regression: the trusted copy runs from the git dir, so its own .env must come from COMMIT_GUARD_REPO_ROOT.
        main = _new_repo(self.tmp, "env-main", self.env)
        _sh(["git", "-c", "commit.gpgsign=false", "commit", "-q", "--allow-empty", "-m", "seed"], cwd=main, env=self.env)
        (main / ".env").write_text("OPENROUTER_API_KEY=dummy-main-key\n")  # temp dummy, never the live .env
        linked = self.tmp / "env-linked"
        self.assertEqual(_sh(["git", "worktree", "add", "-q", "-b", "env-wt", str(linked)], cwd=main, env=self.env).returncode, 0)
        (linked / ".env").write_text("OPENROUTER_API_KEY=dummy-worktree-key\n")
        gd = Path(_sh(["git", "rev-parse", "--absolute-git-dir"], cwd=linked, env=self.env).stdout.strip())
        copy_dir = gd / "commit-guard"
        copy_dir.mkdir()
        shutil.copy2(REPO_ROOT / "scripts" / "jev.py", copy_dir / "jev.py")
        env = {**self.env, "COMMIT_GUARD_REPO_ROOT": str(linked)}
        r = _sh([sys.executable, "-c", "import jev; print(jev._key())"], cwd=copy_dir, env=env)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(r.stdout.strip(), "dummy-worktree-key")

    def test_external_git_dir_returns_no_env_instead_of_the_git_dir_parent(self):
        work = self.tmp / "work"
        r = _sh(["git", "init", "-q", f"--separate-git-dir={self.tmp / 'external.git'}", str(work)],
                cwd=self.tmp, env=self.env)
        self.assertEqual(r.returncode, 0, r.stderr)
        r = self._common_env_from(work)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(r.stdout.strip(), "None")
        self.assertIn("no main checkout recorded", r.stderr)


if __name__ == "__main__":
    unittest.main()
