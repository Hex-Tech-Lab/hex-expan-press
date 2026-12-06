import itertools
import json
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "scripts" / "ci"))

import check_workflow_events as cwe  # noqa: E402

ALLOWED = ["pull_request", "pull_request_target", "push", "schedule", "workflow_dispatch"]
_TMP = tempfile.TemporaryDirectory()
_COUNTER = itertools.count()


def make_repo(files: dict[str, str], allowed_text: str | None = None) -> tuple[Path, Path]:
    """Returns (allow_list_file, workflows_dir) in a temp dir that is removed when the test process exits."""
    root = Path(_TMP.name) / f"case{next(_COUNTER)}"
    root.mkdir()
    allow_list = root / "allowed-events.json"
    allow_list.write_text(
        allowed_text if allowed_text is not None else json.dumps({"allowed_events": ALLOWED}), encoding="utf-8"
    )
    workflows = root / "workflows"
    workflows.mkdir()
    for name, body in files.items():
        (workflows / name).write_text(body, encoding="utf-8")
    return allow_list, workflows


class CheckWorkflowEvents(unittest.TestCase):
    def test_allowed_triggers_pass(self):
        allow, wf = make_repo({"ci.yml": "on:\n  push:\n  pull_request:\njobs: {}\n"})
        self.assertEqual(cwe.check(allow, wf), [])

    def test_list_form_trigger_is_read(self):
        allow, wf = make_repo({"a.yml": "on: [push, schedule]\njobs: {}\n"})
        self.assertEqual(cwe.check(allow, wf), [])

    def test_unlisted_trigger_is_reported_with_file_and_event(self):
        allow, wf = make_repo({"rel.yml": "on:\n  release:\n    types: [published]\njobs: {}\n"})
        problems = cwe.check(allow, wf)
        self.assertEqual(len(problems), 1)
        self.assertIn("rel.yml", problems[0])
        self.assertIn("'release'", problems[0])

    def test_bare_string_trigger(self):
        allow, wf = make_repo({"x.yml": "on: issue_comment\njobs: {}\n"})
        self.assertIn("'issue_comment'", cwe.check(allow, wf)[0])

    def test_yaml_extension_is_checked(self):
        allow, wf = make_repo({"w.yaml": "on: workflow_run\njobs: {}\n"})
        self.assertIn("'workflow_run'", cwe.check(allow, wf)[0])

    def test_missing_on_key_is_an_error_not_a_pass(self):
        allow, wf = make_repo({"n.yml": "jobs: {}\n"})
        with self.assertRaises(ValueError):
            cwe.check(allow, wf)

    def test_empty_on_key_is_an_error_not_a_pass(self):
        allow, wf = make_repo({"e.yml": "on:\njobs: {}\n"})
        with self.assertRaises(ValueError):
            cwe.check(allow, wf)

    def test_nested_trigger_list_exits_2_not_a_traceback(self):
        allow, wf = make_repo({"nested.yml": "on: [[push]]\njobs: {}\n"})
        self.assertEqual(cwe.main(["--allow-list", str(allow), "--workflows", str(wf)]), 2)

    def test_bad_allow_list_is_an_error_not_a_pass(self):
        allow, wf = make_repo({"ci.yml": "on: push\njobs: {}\n"}, allowed_text='{"allowed_events": "push"}')
        with self.assertRaises(ValueError):
            cwe.check(allow, wf)

    def test_allow_list_argument_is_the_only_source_of_allowed_events(self):
        # This proves the checker's contract only: the allow-list is an argument, and a file the PR side supplies
        # (the workflows) cannot change it. It does NOT prove the CI trust boundary. The boundary holds only once the
        # The lint-ci.yml workflow would read the allow-list from the base branch checkout; that wiring is a separate, open step.
        trusted_allow, _ = make_repo({})
        _, pr_workflows = make_repo({"rel.yml": "on: release\njobs: {}\n"})
        self.assertEqual(len(cwe.check(trusted_allow, pr_workflows)), 1)

    def test_main_returns_1_for_a_blocked_trigger_and_2_for_unreadable_input(self):
        allow, wf = make_repo({"rel.yml": "on: release\njobs: {}\n"})
        self.assertEqual(cwe.main(["--allow-list", str(allow), "--workflows", str(wf)]), 1)
        allow2, wf2 = make_repo({})
        self.assertEqual(cwe.main(["--allow-list", str(allow2), "--workflows", str(wf2)]), 2)

    def test_missing_allow_list_exits_2_and_is_never_a_default(self):
        _, wf = make_repo({"ci.yml": "on: push\njobs: {}\n"})
        missing = Path(_TMP.name) / "no-such-allow-list.json"
        self.assertEqual(cwe.main(["--allow-list", str(missing), "--workflows", str(wf)]), 2)

    def test_malformed_yaml_exits_2(self):
        allow, wf = make_repo({"bad.yml": "on: [push\njobs: {}\n"})
        self.assertEqual(cwe.main(["--allow-list", str(allow), "--workflows", str(wf)]), 2)

    def test_empty_workflow_file_exits_2_not_a_skip(self):
        allow, wf = make_repo({"empty.yml": ""})
        self.assertEqual(cwe.main(["--allow-list", str(allow), "--workflows", str(wf)]), 2)

    def test_top_level_list_exits_2(self):
        allow, wf = make_repo({"list.yml": "- push\n- schedule\n"})
        self.assertEqual(cwe.main(["--allow-list", str(allow), "--workflows", str(wf)]), 2)

    def test_non_string_event_in_list_exits_2(self):
        allow, wf = make_repo({"int.yml": "on: [push, 1]\njobs: {}\n"})
        self.assertEqual(cwe.main(["--allow-list", str(allow), "--workflows", str(wf)]), 2)

    def test_scalar_non_string_on_exits_2(self):
        allow, wf = make_repo({"scalar.yml": "on: 1\njobs: {}\n"})
        self.assertEqual(cwe.main(["--allow-list", str(allow), "--workflows", str(wf)]), 2)

    def test_workflows_path_that_is_a_file_exits_2(self):
        allow, _ = make_repo({})
        not_a_dir = Path(_TMP.name) / "a-file.yml"
        not_a_dir.write_text("on: push\n", encoding="utf-8")
        self.assertEqual(cwe.main(["--allow-list", str(allow), "--workflows", str(not_a_dir)]), 2)

    def test_error_lines_name_the_file_and_the_event(self):
        import io
        import contextlib

        allow, wf = make_repo({"rel.yml": "on: release\njobs: {}\n"})
        err = io.StringIO()
        with contextlib.redirect_stderr(err):
            cwe.main(["--allow-list", str(allow), "--workflows", str(wf)])
        self.assertIn("::error::rel.yml: trigger 'release'", err.getvalue())

    def test_duplicate_on_key_exits_2_not_a_pass(self):
        # PyYAML would keep only the last `on:` and pass a blocked `release`; the checker must refuse the file.
        allow, wf = make_repo({"dup.yml": "on: release\non: push\njobs: {}\n"})
        self.assertEqual(cwe.main(["--allow-list", str(allow), "--workflows", str(wf)]), 2)

    def test_non_object_allow_list_exits_2_not_a_traceback(self):
        _, wf = make_repo({"ci.yml": "on: push\njobs: {}\n"})
        bad = Path(_TMP.name) / "list-allow-list.json"
        bad.write_text("[1]", encoding="utf-8")
        self.assertEqual(cwe.main(["--allow-list", str(bad), "--workflows", str(wf)]), 2)

    def test_repo_as_committed_passes(self):
        self.assertEqual(
            cwe.main(
                [
                    "--allow-list",
                    str(ROOT / ".github/security/allowed-events.json"),
                    "--workflows",
                    str(ROOT / ".github/workflows"),
                ]
            ),
            0,
        )


if __name__ == "__main__":
    unittest.main()
