"""Tests for scripts/commit_guard.py and the scripts/jev.py client it gates on.

Run: python3 -m unittest discover -s scripts/__tests__ -p 'test_*.py'   (pytest is not installed here)
Jev is never called over the network: commit_guard.decide / urllib are patched.
"""
import contextlib
import io
import json
import os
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

    def _decide(self, effects, **kwargs):
        """Run decide() against a scripted urlopen. Returns (answer, calls, sleeps, stderr)."""
        err, sleeps = io.StringIO(), []
        with mock.patch.object(jev, "_key", return_value="k"), \
                mock.patch.object(jev.urllib.request, "urlopen", side_effect=effects) as urlopen, \
                mock.patch.object(jev.time, "sleep", side_effect=sleeps.append), \
                contextlib.redirect_stderr(err):
            answer = jev.decide("x", {}, **kwargs)
        return answer, urlopen.call_count, sleeps, err.getvalue()

    @staticmethod
    def _http(code):
        return jev.urllib.error.HTTPError(jev.URL, code, "x", {}, None)

    def test_transient_failures_are_retried_with_backoff_and_logged(self):
        transient = [jev.urllib.error.URLError("handshake timed out"), TimeoutError("slow"),
                     ConnectionResetError("reset"), self._http(408), self._http(429), self._http(503),
                     jev.urllib.error.URLError(TimeoutError("handshake")), jev.http.client.RemoteDisconnected("gone"),
                     jev.http.client.IncompleteRead(b""), jev.http.client.BadStatusLine("x"),
                     jev.ssl.SSLEOFError("eof"), jev.urllib.error.URLError(jev.ssl.SSLEOFError("eof"))]
        for failure in transient:
            with self.subTest(failure=repr(failure)):
                ok = io.BytesIO(b'{"answers": {"q": {"noul": 0.1}}}')
                answer, calls, sleeps, err = self._decide([failure, ok], attempts=3)
                self.assertEqual(answer, {"q": {"noul": 0.1}})
                self.assertEqual((calls, len(sleeps)), (2, 1))
                self.assertIn("jev: call failed", err)

    def test_connection_dropped_while_reading_the_body_is_retried(self):
        dropped = mock.MagicMock()
        dropped.read.side_effect = jev.http.client.IncompleteRead(b"{")
        dropped.__enter__.return_value = dropped
        answer, calls, _, _ = self._decide([dropped, io.BytesIO(b'{"answers": {"q": 1}}')], attempts=2)
        self.assertEqual((answer, calls), ({"q": 1}, 2))

    def test_gives_up_with_none_after_the_last_attempt(self):
        answer, calls, sleeps, err = self._decide([TimeoutError("slow")] * 3, attempts=3)
        self.assertIsNone(answer)
        self.assertEqual(calls, 3)
        self.assertEqual(sleeps, [1, 2])
        self.assertEqual(err.count("jev: call failed"), 3)

    def test_permanent_failures_are_not_retried(self):
        bad_cert = jev.ssl.SSLCertVerificationError("untrusted")
        bad_cert.reason = "CERTIFICATE_VERIFY_FAILED"  # the C layer sets a string here
        for effect in (self._http(400), self._http(401), self._http(403), self._http(404), self._http(422),
                       io.BytesIO(b"not json"), bad_cert, jev.urllib.error.URLError(bad_cert)):
            with self.subTest(effect=repr(effect)):
                answer, calls, sleeps, err = self._decide([effect], attempts=3)
                self.assertIsNone(answer)
                self.assertIn("jev: call failed", err)
                self.assertEqual((calls, sleeps), (1, []))

    def test_a_response_without_an_answers_object_is_none_and_logged(self):
        for body in (b'{"error": "x"}', b'{"answers": []}', b'[]', b'{"answers": null}'):
            with self.subTest(body=body):
                answer, calls, _, err = self._decide([io.BytesIO(body)], attempts=3)
                self.assertEqual((answer, calls), (None, 1))
                self.assertIn("jev: call failed", err)

    def test_attempts_must_be_a_whole_number_from_one(self):
        for bad in (0, -1, 1.5, True, "2", None):
            with self.subTest(attempts=bad), self.assertRaisesRegex(ValueError, "whole number from 1"):
                jev.decide("x", {}, attempts=bad)

    def test_backoff_doubles_up_to_the_shipped_attempts(self):
        attempts = commit_guard.load_settings()["attempts"]
        answer, calls, sleeps, _ = self._decide([TimeoutError("slow")] * attempts, attempts=attempts)
        self.assertEqual((answer, calls, sleeps), (None, 3, [1, 2]))

    def test_default_is_a_single_attempt(self):
        answer, calls, _, _ = self._decide([TimeoutError("slow")])
        self.assertIsNone(answer)
        self.assertEqual(calls, 1)

    CLEAN = {"business_sensitive": {"noul": 0.01}, "secret_like": {"noul": 0.01}}

    @staticmethod
    def _file_diff(name, line):
        return f"diff --git a/{name} b/{name}\n--- a/{name}\n+++ b/{name}\n@@ -0,0 +1 @@\n+{line}\n"

    def _guard(self, diff, answers, override=""):
        """Run the guard on a diff with scripted Jev answers. Returns (exit code, output, decide mock)."""
        with tempfile.TemporaryDirectory() as tmp:
            diff_file = Path(tmp) / "one.diff"
            diff_file.write_text(diff)
            out = io.StringIO()
            with mock.patch.object(sys, "argv", ["commit_guard.py", "--diff-file", str(diff_file)]), \
                    mock.patch.dict(os.environ, {"COMMIT_GUARD_ALLOW_UNCHECKED": override}), \
                    mock.patch.object(commit_guard, "decide", side_effect=answers) as decide, \
                    contextlib.redirect_stdout(out), self.assertRaises(SystemExit) as exit_:
                commit_guard.main()
        return exit_.exception.code, out.getvalue(), decide

    def test_guard_asks_for_retries_and_still_blocks_when_unchecked(self):
        code, out, decide = self._guard(self._file_diff("a.md", "hello"), [None])
        self.assertEqual(decide.call_args.kwargs, {"timeout": 20, "attempts": 3})
        self.assertEqual(code, 1)
        self.assertIn("NOT checked by Jev", out)

    def test_guard_treats_a_bad_probability_as_unchecked(self):
        for bad in (float("nan"), float("-inf"), -1, "0.9", None, False, [0.1]):
            for broken, other in (("business_sensitive", "secret_like"), ("secret_like", "business_sensitive")):
                with self.subTest(bad=bad, broken=broken):
                    answer = {broken: {"noul": bad}, other: {"noul": 0.01}}
                    err = io.StringIO()
                    with contextlib.redirect_stderr(err):
                        code, out, _ = self._guard(self._file_diff("a.md", "hello"), [answer])
                        overridden, warned, _ = self._guard(self._file_diff("a.md", "hello"), [answer], override="1")
                    self.assertEqual(code, 1)
                    self.assertIn("1 hunk(s) NOT checked by Jev", out)
                    self.assertIn(f"unusable {broken} score in a.md", err.getvalue())
                    self.assertEqual(overridden, 0)
                    self.assertIn("WARNING: 1 hunk(s) NOT checked by Jev", warned)

    def test_guard_blocks_on_one_high_score_even_if_the_other_answer_is_bad(self):
        for override in ("", "1"):
            for high, bad in (("secret_like", "business_sensitive"), ("business_sensitive", "secret_like")):
                for score in (0.8, 0.95):
                    with self.subTest(override=override, high=high, score=score):
                        answer = {bad: {"noul": float("nan")}, high: {"noul": score}}
                        code, out, _ = self._guard(self._file_diff("a.md", "hello"), [answer], override=override)
                        self.assertEqual(code, 1)
                        self.assertIn(f"BLOCK: Jev p={score:.2f} on a.md", out)

    def test_guard_blocks_on_a_score_of_one_or_more_even_with_the_override(self):
        for score in (1, 1.0, 1.5, 99, float("inf"), True):
            for name, other in (("business_sensitive", "secret_like"), ("secret_like", "business_sensitive")):
                for override in ("", "1"):
                    with self.subTest(score=score, name=name, override=override):
                        answer = {name: {"noul": score}, other: {"noul": 0.01}}
                        code, out, _ = self._guard(self._file_diff("a.md", "hello"), [answer], override=override)
                        self.assertEqual(code, 1)
                        self.assertIn("BLOCK: Jev p=1.00 on a.md", out)

    def test_guard_treats_a_middle_score_with_a_missing_answer_as_unchecked(self):
        for score in (0.5, 0.6, 0.79):
            for name in ("business_sensitive", "secret_like"):
                for override, code_wanted, verdict in (("", 1, "BLOCK"), ("1", 0, "CLEAR-WITH-UNCHECKED")):
                    with self.subTest(score=score, name=name, override=override), \
                            contextlib.redirect_stderr(io.StringIO()):
                        code, out, _ = self._guard(self._file_diff("a.md", "hello"), [{name: {"noul": score}}], override=override)
                        self.assertEqual(code, code_wanted)
                        self.assertIn("1 hunk(s) NOT checked by Jev", out)
                        self.assertIn(f"COMMIT-GUARD: {verdict} (checked 0, unchecked 1)", out)

    def test_guard_recovers_through_the_real_client(self):
        ok = io.BytesIO(b'{"answers": {"business_sensitive": {"noul": 0.01}, "secret_like": {"noul": 0.02}}}')
        with mock.patch.object(jev, "_key", return_value="k"), mock.patch.object(jev.time, "sleep"), \
                mock.patch.object(jev.urllib.request, "urlopen",
                                  side_effect=[self._http(503), self._http(503), ok]) as urlopen, \
                contextlib.redirect_stderr(io.StringIO()):
            code, out, _ = self._guard(self._file_diff("a.md", "hello"), jev.decide)
        self.assertEqual((code, urlopen.call_count), (0, 3))
        self.assertEqual(urlopen.call_args.kwargs["timeout"], 20)
        self.assertIn("COMMIT-GUARD: CLEAR (checked 1, unchecked 0)", out)

    def test_successful_client_retry_resets_the_guard_outage_streak(self):
        settings = commit_guard.load_settings()
        attempts, outage_after = settings["attempts"], settings["outage_after"]
        self.assertGreater(attempts, 1)
        self.assertGreater(outage_after, 1)
        ok = io.BytesIO(b'{"answers": {"business_sensitive": {"noul": 0.01}, "secret_like": {"noul": 0.02}}}')
        effects = ([TimeoutError("slow")] * ((outage_after - 1) * attempts)
                   + [self._http(503), ok]
                   + [TimeoutError("slow")] * (outage_after * attempts))
        diff = "".join(self._file_diff(f"f{i}.md", "hello") for i in range(2 * outage_after + 1))
        err = io.StringIO()
        with mock.patch.object(jev, "_key", return_value="k"), mock.patch.object(jev.time, "sleep"), \
                mock.patch.object(jev.urllib.request, "urlopen", side_effect=effects) as urlopen, \
                contextlib.redirect_stderr(err):
            code, _, decide = self._guard(diff, jev.decide)
        self.assertEqual(code, 1)
        self.assertEqual(decide.call_count, 2 * outage_after)
        self.assertEqual([c.kwargs["attempts"] for c in decide.call_args_list], [attempts] * (2 * outage_after))
        self.assertEqual(urlopen.call_count, (2 * outage_after - 1) * attempts + 2)
        self.assertEqual(err.getvalue().count("Jev counts as down"), 1)

    def test_guard_override_lets_unanswered_hunks_through_with_a_warning(self):
        diff = "".join(self._file_diff(f"f{i}.md", "hello") for i in range(5))
        code, out, decide = self._guard(diff, [None] * 5, override="1")
        self.assertEqual((code, decide.call_count), (0, 5))
        self.assertIn("WARNING: 5 hunk(s) NOT checked by Jev", out)

    def test_guard_stops_calling_jev_in_an_outage_but_still_blocks_and_scans(self):
        limit = commit_guard.load_settings()["outage_after"]
        self.assertEqual(limit, 3)
        diff = "".join(self._file_diff(f"f{i}.md", "hello") for i in range(limit + 5))
        diff += self._file_diff("last.md", "sk-" + "a" * 40)
        malformed = {"business_sensitive": {"noul": 0.01}}
        err = io.StringIO()
        with contextlib.redirect_stderr(err):
            code, out, decide = self._guard(diff, [None] * (limit - 1) + [malformed])
        self.assertEqual(err.getvalue().count("Jev counts as down"), 1)
        self.assertEqual(decide.call_count, limit)
        self.assertEqual(code, 1)
        self.assertIn(f"BLOCK: {limit + 5} hunk(s) NOT checked by Jev", out)
        self.assertIn("BLOCK: key-like string in last.md", out)
        self.assertNotIn("aaaa", out)  # the text itself stays out of the public log

    def test_guard_outage_count_restarts_after_an_answer(self):
        limit = commit_guard.load_settings()["outage_after"]
        answers = ([None] * (limit - 1) + [self.CLEAN]) * 2
        diff = "".join(self._file_diff(f"f{i}.md", "hello") for i in range(len(answers)))
        code, _, decide = self._guard(diff, answers)
        self.assertEqual((code, decide.call_count), (1, len(answers)))

    def test_guard_goes_back_to_full_attempts_after_an_outage(self):
        diff = "".join(self._file_diff(f"f{i}.md", "hello") for i in range(5))
        _, _, decide = self._guard(diff, [None] * 3 + [self.CLEAN] * 2, override="1")
        self.assertEqual([c.kwargs["attempts"] for c in decide.call_args_list], [3, 3, 3, 1, 3])

    def test_guard_flags_a_middle_score_and_lets_the_commit_through(self):
        for score, verdict in ((0.49, "PASS"), (0.5, "FLAG"), (0.79, "FLAG")):
            with self.subTest(score=score):
                answer = {"business_sensitive": {"noul": score}, "secret_like": {"noul": 0.01}}
                code, out, _ = self._guard(self._file_diff("a.md", "hello"), [answer])
                self.assertEqual(code, 0)
                self.assertIn(f"{verdict} (p={score:.2f}): a.md", out)
                self.assertIn("COMMIT-GUARD: CLEAR (checked 1, unchecked 0)", out)

    def test_guard_obeys_the_values_in_its_settings_file(self):
        custom = {"flag_at": 0.1, "block_at": 0.3, "timeout_seconds": 25, "attempts": 2, "outage_after": 1}

        def answer(score):
            return {"business_sensitive": {"noul": score}, "secret_like": {"noul": 0.01}}
        diff = "".join(self._file_diff(f"f{i}.md", "hello") for i in range(4))
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "settings.json"
            path.write_text(json.dumps(custom))
            with mock.patch.object(commit_guard, "SETTINGS", path), contextlib.redirect_stderr(io.StringIO()) as err:
                code, out, decide = self._guard(diff, [answer(0.2), answer(0.4), None])
        self.assertEqual(code, 1)
        self.assertIn("FLAG (p=0.20): f0.md", out)
        self.assertIn("BLOCK: Jev p=0.40 on f1.md", out)
        # outage_after is 1, so the fourth hunk gets no call.
        self.assertEqual([c.kwargs for c in decide.call_args_list], [{"timeout": 25, "attempts": 2}] * 3)
        self.assertIn("Jev counts as down after 1 hunks", err.getvalue())
        self.assertIn("COMMIT-GUARD: BLOCK (checked 2, unchecked 2)", out)

    def test_guard_blocks_when_its_settings_are_missing_or_invalid(self):
        good = commit_guard.load_settings()
        self.assertEqual(good, {"flag_at": 0.5, "block_at": 0.8, "timeout_seconds": 20, "attempts": 3, "outage_after": 3})
        whole, wait, score = "must be whole numbers", "timeout_seconds must be from 20 to 600", "flag_at must be above"
        limit = "flag_at must be at most 0.5 and block_at at most 0.8"
        bad = [(None, "No such file"), ("not json", "Expecting value"), ("[]", "exactly these keys"), ("{}", "exactly these keys")]
        bad += [(json.dumps({**good, **change}), reason) for change, reason in (
            ({"attempts": 0}, whole), ({"attempts": True}, "must be a number"), ({"attempts": 2.5}, whole),
            ({"outage_after": 0}, whole), ({"timeout_seconds": 0}, wait), ({"timeout_seconds": 19}, wait), ({"timeout_seconds": float("nan")}, wait),
            ({"timeout_seconds": 9999}, wait), ({"flag_at": 0.9}, score), ({"flag_at": 0}, score), ({"flag_at": 0.8}, score), ({"attempts": 4}, "attempts must be at most 3"), ({"outage_after": 4}, "outage_after at most 3"), ({"block_at": 0.81}, limit), ({"flag_at": 0.51}, limit), ({"block_at": 1.1}, limit),
            ({"extra": 1}, "exactly these keys"))]
        for text, reason in bad:
            for override in ("", "1"):
                with self.subTest(text=text, override=override), tempfile.TemporaryDirectory() as tmp:
                    path = Path(tmp) / "settings.json"
                    if text is not None:
                        path.write_text(text)
                    with mock.patch.object(commit_guard, "SETTINGS", path):
                        code, out, decide = self._guard(self._file_diff("a.md", "hello"), [], override=override)
                    self.assertEqual((code, decide.call_count), (1, 0))
                    self.assertRegex(out, f"BLOCK: guard settings missing or invalid: settings.json: .*{reason}")
                    self.assertIn("COMMIT-GUARD: BLOCK (checked 0, unchecked 1)", out)

    def test_guard_blocks_when_git_cannot_show_the_staged_changes(self):
        real = subprocess.run
        for failing in (["git", "diff", "--cached"], ["git", "diff", "--cached", "--name-only"]):
            def fake(cmd, *args, **kwargs):
                if cmd == failing or (len(failing) == 4 and cmd[:4] == failing):
                    return subprocess.CompletedProcess(cmd, 128, "", "fatal: bad index")
                if cmd[:3] == ["git", "diff", "--cached"]:
                    return subprocess.CompletedProcess(cmd, 0, "", "")
                return real(cmd, *args, **kwargs)
            out = io.StringIO()
            with self.subTest(failing=failing), mock.patch.object(commit_guard.subprocess, "run", side_effect=fake), \
                    mock.patch.object(sys, "argv", ["commit_guard.py"]), contextlib.redirect_stdout(out), \
                    self.assertRaises(SystemExit) as exit_:
                commit_guard.main()
            self.assertEqual(exit_.exception.code, 1)
            self.assertIn("BLOCK: git could not list the staged changes", out.getvalue())

    def test_no_jev_makes_no_call_and_does_not_read_the_settings(self):
        with tempfile.TemporaryDirectory() as tmp, mock.patch.object(commit_guard, "SETTINGS", Path(tmp) / "missing.json"):
            code, out, decide = run_guard(self._file_diff("a.md", "hello"), decide_result=None, extra_args=("--no-jev",))
        self.assertEqual((code, decide.call_count), (0, 0))
        self.assertIn("COMMIT-GUARD: CLEAR (deterministic checks only: --no-jev)", out)

    def test_guard_blocks_when_git_is_not_installed(self):
        out = io.StringIO()
        with mock.patch.object(commit_guard.subprocess, "run", side_effect=FileNotFoundError(2, "No such file or directory")), \
                mock.patch.object(sys, "argv", ["commit_guard.py"]), contextlib.redirect_stdout(out), \
                self.assertRaises(SystemExit) as exit_:
            commit_guard.main()
        self.assertEqual(exit_.exception.code, 1)
        self.assertIn("BLOCK: git could not be run", out.getvalue())

    def test_guard_override_never_skips_a_call(self):
        n = commit_guard.load_settings()["outage_after"] + 3
        diff = "".join(self._file_diff(f"f{i}.md", "hello") for i in range(n))
        flagged = {"business_sensitive": {"noul": 0.99}, "secret_like": {"noul": 0.01}}
        code, out, decide = self._guard(diff, [None] * (n - 1) + [flagged], override="1")
        self.assertEqual(decide.call_count, n)
        # In an outage the override path falls back to one attempt per hunk.
        attempts = [c.kwargs["attempts"] for c in decide.call_args_list]
        self.assertEqual(attempts, [commit_guard.load_settings()["attempts"]] * commit_guard.load_settings()["outage_after"] + [1] * 3)
        self.assertEqual(code, 1)
        self.assertIn("BLOCK: Jev p=0.99", out)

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


class PrivateMaterialGuardTest(unittest.TestCase):
    """Audit H1 (2026-12-19): moved files and personal addresses must not come back."""

    def test_moved_private_file_is_blocked(self):
        code, out, _ = run_guard(diff_adding(["notes"], path="payments/DEPLOY-NOTES.md"), decide_result=CLEAN)
        self.assertEqual(code, 1)
        self.assertIn("forbidden path staged: payments/DEPLOY-NOTES.md", out)

    def test_personal_email_outside_tests_is_blocked_without_echoing_it(self):
        address = "someone" + "@" + "gmail.com"
        code, out, _ = run_guard(diff_adding([f'{{"note":"linked to {address}"}}'], path="docs/agent_ledger.jsonl"), decide_result=CLEAN)
        self.assertEqual(code, 1)
        self.assertIn("personal email address in docs/agent_ledger.jsonl", out)
        self.assertNotIn(address, out)

    def test_personal_email_in_a_test_fixture_is_allowed(self):
        address = "ann" + "@" + "gmail.com"
        code, out, _ = run_guard(diff_adding([f'expect("{address}")'], path="web/src/lib/__tests__/buyer-email.test.ts"), decide_result=CLEAN)
        self.assertEqual(code, 0, out)

    def test_company_address_is_not_a_personal_email(self):
        code, out, _ = run_guard(diff_adding(["support@expanpress.com"], path="docs/notes.md"), decide_result=CLEAN)
        self.assertEqual(code, 0, out)

    def test_regional_and_extra_provider_domains_are_personal(self):
        for domain in ("yahoo.co.uk", "hotmail.co.uk", "outlook.fr", "pm.me", "aol.com", "gmx.de"):
            address = "someone" + "@" + domain
            code, out, _ = run_guard(diff_adding([f"contact {address}."], path="docs/notes.md"), decide_result=CLEAN)
            self.assertEqual(code, 1, domain)

    def test_lookalike_host_is_not_a_personal_mailbox(self):
        address = "ops" + "@" + "gmail.com.example"
        code, out, _ = run_guard(diff_adding([address], path="docs/notes.md"), decide_result=CLEAN)
        self.assertEqual(code, 0, out)

    def test_dot_only_text_without_at_sign_is_fast(self):
        import time
        start = time.monotonic()
        self.assertFalse(commit_guard.has_personal_email(".".join(["a"] * 20000)))
        self.assertLess(time.monotonic() - start, 0.5)

    def test_json_fixture_under_test_suffix_is_exempt(self):
        address = "ann" + "@" + "gmail.com"
        code, out, _ = run_guard(diff_adding([f'"{address}"'], path="web/fixtures/buyers.test.json"), decide_result=CLEAN)
        self.assertEqual(code, 0, out)

    def test_personal_email_in_a_staged_filename_is_blocked(self):
        address = "ann" + "@" + "gmail.com"
        code, out, _ = run_guard(diff_adding(["hello"], path=f"docs/{address}.md"), decide_result=CLEAN)
        self.assertEqual(code, 1)
        self.assertIn("personal email address in a staged path", out)
        self.assertNotIn(address, out)

    def test_rename_only_to_a_moved_path_is_blocked(self):
        diff = ("diff --git a/docs/old.md b/payments/DEPLOY-NOTES.md\nsimilarity index 100%\n"
                "rename from docs/old.md\nrename to payments/DEPLOY-NOTES.md\n")
        code, out, _ = run_guard(diff, decide_result=CLEAN, extra_args=("--no-jev",))
        self.assertEqual(code, 1)
        self.assertIn("forbidden path staged: payments/DEPLOY-NOTES.md", out)

    def test_quoted_path_is_decoded_and_its_lines_are_checked(self):
        address = "ann" + "@" + "gmail.com"
        diff = ('diff --git "a/docs/\\303\\251quipe.md" "b/docs/\\303\\251quipe.md"\n--- /dev/null\n'
                '+++ "b/docs/\\303\\251quipe.md"\n@@ -0,0 +1 @@\n+' + address + "\n")
        self.assertEqual(commit_guard.hunks(diff)[0][0], "docs/\u00e9quipe.md")
        code, out, _ = run_guard(diff, decide_result=CLEAN, extra_args=("--no-jev",))
        self.assertEqual(code, 1)
        self.assertIn("personal email address in docs/\u00e9quipe.md", out)

    def test_copy_of_moved_content_under_a_new_path_is_blocked(self):
        lines = [f"this is a distinctive private planning line number {i} for the test" for i in range(4)]
        with tempfile.TemporaryDirectory() as tmp:
            fp = Path(tmp) / "fp.txt"
            fp.write_text("\n".join(commit_guard._line_hash(line) for line in lines) + "\n")
            real_load = commit_guard.load_fingerprints
            with mock.patch.object(commit_guard, "load_fingerprints", lambda: real_load(fp)):
                code, out, _ = run_guard(diff_adding(lines[:3], path="docs/renamed-plan.md"), decide_result=CLEAN, extra_args=("--no-jev",))
                self.assertEqual(code, 1)
                self.assertIn("3 lines in docs/renamed-plan.md match a file moved to the private repo", out)
                code, out, _ = run_guard(diff_adding(lines[:2], path="docs/renamed-plan.md"), decide_result=CLEAN, extra_args=("--no-jev",))
                self.assertEqual(code, 0, out)

    def test_line_separator_in_an_added_line_does_not_hide_its_tail(self):
        address = "ann" + "@" + "gmail.com"
        diff = diff_adding(["contact\u2028" + address], path="docs/notes.md")
        code, out, _ = run_guard(diff, decide_result=CLEAN, extra_args=("--no-jev",))
        self.assertEqual(code, 1)
        self.assertIn("personal email address in docs/notes.md", out)
        self.assertNotIn(address, out)

    def test_line_separators_do_not_split_moved_content_past_the_fingerprints(self):
        lines = [f"this is a distinctive private planning line number {i} for the test" for i in range(3)]
        with tempfile.TemporaryDirectory() as tmp:
            fp = Path(tmp) / "fp.txt"
            fp.write_text("\n".join(commit_guard._line_hash(line) for line in lines) + "\n")
            real_load = commit_guard.load_fingerprints
            disguised = [line.replace(" ", "\u2028") for line in lines]
            with mock.patch.object(commit_guard, "load_fingerprints", lambda: real_load(fp)):
                code, out, _ = run_guard(diff_adding(disguised, path="docs/x.md"), decide_result=CLEAN, extra_args=("--no-jev",))
        self.assertEqual(code, 1)
        self.assertIn("match a file moved to the private repo", out)

    def test_address_in_a_staged_filename_with_an_extension_is_blocked_and_redacted(self):
        address = "ann" + "@" + "gmail.com"
        path = f"docs/{address}.json"
        code, out, _ = run_guard(diff_adding(["ordinary content"], path=path), decide_result=CLEAN, extra_args=("--no-jev",))
        self.assertEqual(code, 1)
        self.assertIn("personal email address in a staged path", out)
        self.assertNotIn(address, out)

    def test_lookalike_domain_in_a_staged_filename_is_not_blocked(self):
        path = "docs/fixture" + "@" + "gmail.commercial"
        self.assertFalse(commit_guard.path_has_personal_email(path))
        self.assertTrue(commit_guard.path_has_personal_email("docs/ann" + "@" + "gmail.com/notes.md"))

    def test_shipped_fingerprint_file_loads(self):
        self.assertGreater(len(commit_guard.load_fingerprints()), 100)

    def test_unreadable_fingerprint_manifest_blocks(self):
        missing = Path(tempfile.gettempdir()) / "commit-guard-no-such-manifest.txt"
        self.assertIsNone(commit_guard.load_fingerprints(missing))
        with mock.patch.object(commit_guard, "load_fingerprints", lambda: None):
            code, out, _ = run_guard(diff_adding(["an ordinary line"], path="docs/notes.md"), decide_result=CLEAN, extra_args=("--no-jev",))
        self.assertEqual(code, 1)
        self.assertIn("fingerprint manifest unreadable", out)


if __name__ == "__main__":
    unittest.main()
