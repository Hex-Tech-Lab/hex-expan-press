"""jev._key in a git worktree: the worktree has no .env of its own, so the key must come from the main checkout.

Run: python3 -m unittest discover -s scripts/__tests__ -p 'test_*.py'
Uses throwaway repos under a temp directory; never reads the real .env.
"""
import os
import pathlib
import subprocess
import sys
import tempfile
import unittest
import unittest.mock as mock

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent.parent))
import jev  # noqa: E402

VAR = "OPENROUTER_API_KEY"
FAKE_MAIN = "sk-or-test-main"
FAKE_LOCAL = "sk-or-test-local"


def _git(cwd, *args):
    subprocess.run(["git", "-c", "user.email=test@example.invalid", "-c", "user.name=test", "-c", "commit.gpgsign=false",
                    *args], cwd=cwd, check=True, capture_output=True)


class JevKeyWorktreeTests(unittest.TestCase):
    def setUp(self):
        env = mock.patch.dict(os.environ)
        env.start()
        self.addCleanup(env.stop)
        os.environ.pop(VAR, None)  # the process environment must not supply the key
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = pathlib.Path(tmp.name)
        self.main = root / "main"
        self.main.mkdir()
        _git(self.main, "init", "-q")
        _git(self.main, "commit", "-q", "--allow-empty", "-m", "init")
        self.worktree = root / "wt"
        _git(self.main, "worktree", "add", "-q", str(self.worktree))

    def _write_env(self, directory, *lines):
        (directory / ".env").write_text("\n".join(lines) + "\n")

    def test_worktree_reads_the_main_checkout_env(self):
        self._write_env(self.main, "OTHER=1", f"{VAR}={FAKE_MAIN}")
        self.assertEqual(jev._key(self.worktree), FAKE_MAIN)

    def test_empty_placeholder_line_does_not_hide_the_real_key(self):
        self._write_env(self.main, f"{VAR}=", f"{VAR}={FAKE_MAIN}")
        self.assertEqual(jev._key(self.worktree), FAKE_MAIN)

    def test_checkout_own_env_wins_over_the_main_checkout(self):
        self._write_env(self.main, f"{VAR}={FAKE_MAIN}")
        self._write_env(self.worktree, f"{VAR}={FAKE_LOCAL}")
        self.assertEqual(jev._key(self.worktree), FAKE_LOCAL)

    def test_main_checkout_reads_its_own_env(self):
        self._write_env(self.main, f"{VAR}={FAKE_MAIN}")
        self.assertEqual(jev._key(self.main), FAKE_MAIN)

    def test_no_key_anywhere_returns_none(self):
        self.assertIsNone(jev._key(self.worktree))

    def test_process_environment_still_takes_precedence(self):
        self._write_env(self.main, f"{VAR}={FAKE_MAIN}")
        os.environ[VAR] = FAKE_LOCAL
        self.assertEqual(jev._key(self.worktree), FAKE_LOCAL)

    def test_non_git_directory_without_a_key_returns_none(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        plain = pathlib.Path(tmp.name)
        self._write_env(plain, "OTHER=1")
        self.assertIsNone(jev._key(plain))

    def test_missing_git_binary_cannot_reach_the_main_env(self):
        self._write_env(self.worktree, "OTHER=1")
        self._write_env(self.main, f"{VAR}={FAKE_MAIN}")
        with mock.patch.object(jev.subprocess, "run", side_effect=FileNotFoundError("git")):
            self.assertIsNone(jev._key(self.worktree))


if __name__ == "__main__":
    unittest.main()
