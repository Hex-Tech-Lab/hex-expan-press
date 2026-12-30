# Project lessons: hex-expan (ExpanPress)

Written 2026-11-02 against `origin/master` at 77cc649. The portable form of each lesson is in `ECOSYSTEM_LESSONS.md` (same numbering, E1-E12).

**Status key**

- **CONFIRMED**: checked in this session against git, GitHub (PR, runs, comments) or the repo files. The check is named.
- **UNVERIFIED**: stated in the source facts but not confirmed here. Nothing in this session contradicts it, except where a correction is noted.

Note on the workflow: `.github/workflows/real-browser-latency.yml` on master had the broken Browsertime arguments until PR #116 landed (merged as 4607841 on 2026-11-03).

---

## P1. Browsertime 28.x ignored `--chrome.headless`, and `--version` printed a wrong number

- **What happened.** The real-browser latency workflow passed `--chrome.headless`. Browsertime 28.x ignored it with no error. Chrome ran headed on a runner with no display and failed to start. The `--chrome.args` values were also written without leading dashes (`--chrome.args no-sandbox`). `browsertime --version` printed a wrong number in 28.x.
- **Why.** The unknown option was dropped silently. The version output could not confirm which Browsertime was running.
- **Rule.** Use `--headless` for Browsertime 28.x. Write every Chrome argument with a leading dash, for example `--chrome.args=--no-sandbox`. Read the version from the installed package's `package.json`. Treat a live run as the test for tool arguments.
- **Repo state.** Master (77cc649) still has `--chrome.headless` (line 61) and `--chrome.args no-sandbox` (line 62). The fix is commit `0042880` on PR #116. It is an ancestor of the PR head at check time (`eb25878`), of `593b4a8`, and of the current head `70085a0` (checked).
- **Evidence.**
  - Run `41343160794` failed on commit `a9c5179` (checked with `gh run view`).
  - Runs `41343304723` and `41343374398` passed on `0042880` (checked).
  - Commit `0042880` message: Browsertime 28 reads a top-level `--headless`, and `--chrome.headless` "was ignored without an error" (checked).
  - PR #116, open (checked).
- **Status.** CONFIRMED for the runs, commits, PR and workflow lines. The silent ignore is stated in commit `0042880` ("ignored without an error"), and the `--version` misreport in commit `260acb3` ("prints 1.0.0 for 28.4.0"). Neither was reproduced here, so the live `--version` behaviour is UNVERIFIED.

## P2. The secret and the `--no-sandbox` browser share one job (PR #116)

- **What happened.** In an earlier state of PR #116, Chrome ran with `--no-sandbox` while loading measured pages (sourcery-ai High, anchored at commit `63432a5`). On master, `PROBE_INGEST_SECRET` is injected in a later step of the same `measure` job, so a browser exploit in the earlier step could reach the secret. Master's own flag is written as `no-sandbox` without the dashes (line 62), so Chrome does not receive it (see P1). The shared-job layout is still on master.
- **Why.** A step or job was treated as an isolation boundary. It is not one.
- **Rule.** Split the work into two jobs. The first job runs the browser and has no secrets. The second job holds the secret and posts results, receiving the data through an artifact.
- **Repo state.** Master has one job, `measure` (line 20). The secret is injected at line 74. PR #116's head at check time (2026-11-02) is `70085a0`. Earlier heads `eb25878` and `593b4a8` split the work into `measure` (Chrome, no secrets, no `--no-sandbox`) and `send` (holds `PROBE_INGEST_SECRET`, downloads the results as an artifact). The split is on the PR branch, not on master. At `70085a0` the `send` job sets `environment: probe-ingest`, which Cubic says does not protect the secret while it stays repository-level (see Attribution).
- **Evidence.**
  - sourcery-ai inline review comment on `real-browser-latency.yml`, rated **High**, "Measured pages bypass Chrome's sandbox". Anchored at commit `63432a5`, which passes `--chrome.args=--no-sandbox`. It names the later step that receives `PROBE_INGEST_SECRET` (checked on the API and with `git show`).
  - Job layout on master (checked).
  - PR #116 heads `eb25878`, `593b4a8` and `70085a0`: `rg` finds no `--no-sandbox` in the workflow, and `PROBE_INGEST_SECRET` appears only in the `send` job and the header comment (checked). A PR comment says the High was addressed in `eb2587876` (checked).
- **Attribution.**
  - The High finding is from sourcery-ai (checked on the API).
  - The Cubic P1 on head `70085a0` is API-confirmed: `environment: probe-ingest` does not protect the repository-level `PROBE_INGEST_SECRET` (`.github/workflows/real-browser-latency.yml:114` at `70085a0`; review comment by `cubic-dev-ai[bot]`). It is a different finding from the sourcery High above. An earlier version of this lesson cited a Cubic P1 about a shared job as a "founder paste". No Cubic comment on PR #116 says that, so that attribution is withdrawn.
  - The other Cubic findings on this file (CONFIRMED on the API): a P3 about `chromedriver --version` (review on `0042880`); a P2 that the summary artifact name is not unique across reruns (review on `eb25878`); and a P2 that the file header describes branch dispatch wrongly (review on `70085a0`).

## P3. Vercel Function Storage is team-wide and grows with every production deploy

- **What happened.** Storage kept growing with each production deploy. Moving release files to R2 or B2 did not reduce it. Deployment listing is paginated with `until`, and large results overflowed the tool output.
- **Why.** Stated cause: storage is team-wide and each deploy adds to it, so moving release files does not change the total.
- **Rule.** Before cleanup, confirm what the meter counts and whether it is per team or per project. Page deployment listings with `until`, save the output to a file, and parse it with a script.
- **Evidence.** None in the repo. `rg` over `docs/` and `scripts/` for "Function Storage" matched only this lesson file (CONFIRMED). No other record was found in those folders. No deployment or run IDs were given.
- **Status.** UNVERIFIED.

## P4. Relative paths in skill-gate writes produced a stray copy

- **What happened.** Gate lines were written with a relative path from inside the gate folder. They ended up in a stray copy.
- **Where the records live.** `$(git rev-parse --git-dir)/skill-gates`. In the main checkout the git dir is `.git`, so the folder is `<main checkout>/.git/skill-gates`. It exists and holds `agent_*.md` and `agent_*.txt` files (checked).
- **Rule.** Build the gate path as an absolute path from `git rev-parse --git-dir` before writing. Never write with a relative path from inside the gate folder.
- **Evidence.** Gate folder layout (CONFIRMED). The stray-copy incident itself: UNVERIFIED.

## P5. The latency probe's code sat in an untracked folder with one copy

- **What happened.** The probe's code lived in an untracked folder with a single copy.
- **Current state.** The probe source is committed on `origin/feat/latency-probe-source`: commit `7c3e7cf` ("add the latency probe source under latency-probe/"), with `42a1c99` on top (checked; a docs commit, not probe source). It is not on master. Master tracks only `scripts/latency/summarize-browsertime.mjs` (with its test) and the workflow.
- **Rule.** Deployable code lives in a tracked path on master or on a PR branch. Check `git ls-files` before relying on a folder. An untracked folder is one copy.
- **Evidence.** Commit `7c3e7cf` is the probe source and `42a1c99` is a docs commit (both CONFIRMED). The original untracked state: UNVERIFIED (not seen in this session).

## P6. A neutral Cubic check hid a quota stop

- **What happened.** Cubic reportedly hit its monthly line quota (40,032 of 40,000; UNVERIFIED). Its check then reported neutral on master commits.
- **Rule.** A neutral Cubic check means no review ran. Read the review comments before calling a PR clean.
- **Evidence.** Neutral Cubic check runs on master (check-runs API, CONFIRMED): `0c4e3f5` dated 2026-11-01 (checked directly), and at least 37 more dated 2026-10-16 to 2026-10-25 from one scan of the 100 newest master commits since 2026-10-15. That scan silently dropped some failed API calls, so 37 is a lower bound. A neutral run on 2026-11-01 does not fit the 2026-10-30 resume date in the source facts, so that date is not supported. The quota figures are UNVERIFIED: searches for `40,032` and `40032` in `docs/agent_ledger.jsonl` found nothing. Cubic was active on PR #116, which has reviews on `real-browser-latency.yml` (CONFIRMED).
- **Status.** UNVERIFIED.

## P7. The probe's schedule runs only from master, and each run writes to production

- **What happened.** The probe's cron trigger fires only from the default branch. Branch tests need a manual dispatch. Each run posts signed rows to the probe's ingest endpoint.
- **Repo state.** `.github/workflows/real-browser-latency.yml` has the header comment "Scheduled runs only fire from the default branch. Use workflow_dispatch to test a branch." (line 5). Triggers are `schedule: "*/30 * * * *"` (lines 8-9) and `workflow_dispatch` (line 10). The job posts signed results to the probe using `PROBE_INGEST_SECRET`.
- **Rule.** Test a branch with `gh workflow run real-browser-latency.yml --ref <branch>`. Assume each run writes real rows.
- **Evidence.** Workflow triggers and header (CONFIRMED). The endpoint is `expan-latency-probe.vercel.app/api/ingest` (master line 85, CONFIRMED). The PR #116 branch header (line 7 at `70085a0`) says a branch dispatch posts to the production probe (CONFIRMED on the branch). Cubic's P2 on `70085a0` says that header is wrong if the environment is master-only. Master's header does not say so, and whether master's target is production: UNVERIFIED. The run ID of the incident: UNVERIFIED.

## P8. The identity file has no legal-name field

- **What happened.** An automated name check was run against the identity file. The file has author fields but no legal-name field, so the check could not cover the legal name.
- **Repo state.** The book identity file (`books/<book-id>.json`, main checkout) has `author` and `cover.author` keys and no legal-name key. This check read key paths only. No values were read or printed.
- **Rule.** A name check covers only the fields it reads. Keep the legal name in a separate reference and check against that. Never print the legal name in chat or in commits.
- **Evidence.** Key-path check of the book identity file (CONFIRMED). The incident itself: UNVERIFIED.

## P9. An evidence line claimed a search had run before it ran

- **What happened.** An evidence line said a search had been done before it ran. It was caught and corrected.
- **Rule.** Run the check first, then write the evidence line from its actual output.
- **Evidence.** UNVERIFIED. No PR, run, or commit was given, and none was found in the repo.
- **Status.** UNVERIFIED.

## P10. Use `rg`, `recollq`, `fzf` or the code graph, not `grep`, in the founder's presence

- **What happened.** Instruction from the founder in this session: do not use `grep` when the founder is present.
- **Rule.** Search with `rg`, `recollq -c ~/.recoll-hex-expan -t -q "<query>"`, `fzf`, or the code graph.
- **Evidence.** `CLAUDE.md` "Search tools (binding for all agents)" names `fzf`, the graph and `recoll` (CONFIRMED). It does not mention `rg` or prohibit it; `rg` comes from the founder's instruction. The incident behind the instruction: UNVERIFIED.

## P11. `gh pr checks --watch` blocked the shell for more than 120 seconds

- **What happened.** Run in the foreground, `gh pr checks --watch` blocked the shell for more than 120 seconds.
- **Rule.** Background any long-running `gh` watch and give it a timeout. Poll the result instead of waiting in the foreground.
- **Evidence.** UNVERIFIED. No command log was found in the repo.
- **Status.** UNVERIFIED.

## P12. Only the live run caught the P1 argument error

- **What happened.** The Browsertime flag error in P1 was not caught before the live run. It failed only in the live run (runs `41343160794` failed; `41343304723` and `41343374398` passed on `0042880`). Which pre-push checks ran is not recorded (UNVERIFIED).
- **Repo state.** On master (`77cc649`) no workflow linter is configured: no actionlint, yamllint or zizmor reference in `.github/`, `scripts/` or `package.json` (CONFIRMED). Branch `ci/lint-workflows` (`abb176b`) adds an actionlint workflow at `.github/workflows/lint-ci.yml`; it is not on master. ESLint covers `src` and `payments` only.
- **Rule.** Treat a workflow change that calls an external tool as untested until a live run passes.
- **Evidence.** Run IDs above (CONFIRMED). The claim about what actionlint does and does not check: UNVERIFIED (stated in the source facts; not reproduced here).

## P13. A workflow file in the PR can disable its own gates

- **What happened.** The lint gate on PR 117 runs the workflow file from the PR. A PR can edit `lint-ci.yml` to drop or neutralise the gitleaks and ruff jobs, and the run still passes. Cubic raised this as P1 and Sourcery as Medium on the same root cause.
- **Origin.** PR 117 threads `PRRT_kwDOUrokqs6yfTcc` (Cubic P1, open at triage) and `PRRT_kwDOUrokqs6yfRkt` (Sourcery Medium, open at triage). The header of `.github/workflows/lint-ci.yml` (lines 10-12) states the limit.
- **Lesson or rule.** A check that the PR defines cannot enforce itself. Enforcement comes from branch protection: list the gates as required status checks, so a job the PR removes leaves a missing required check and blocks the merge. A base-controlled workflow (`pull_request_target`, running no PR code) is the code-side follow-up. Until both exist, a gate added by a PR is advisory for that PR. This is an owner action.

## P14. A fallback range must fail closed

- **What happened.** Two PR 117 gates fell back to a narrower range when the expected one was not available. Gitleaks used `HEAD --not --remotes=origin` when the push had no usable before SHA. Once `origin/<branch>` points at HEAD, that range is empty and the job passed with nothing scanned. Ruff fell back to `HEAD~1`, which linted only the last commit of a multi-commit push.
- **Origin.** Sourcery High and Cubic P1 on the gitleaks range (`PRRT_kwDOUrokqs6yfRko`, `PRRT_kwDOUrokqs6yfTcW`, resolved by `f4f8bc4`). Cubic P2 on the ruff fallback (`PRRT_kwDOUrokqs6yfTcl`, resolved by `1cdfef8`). Reproduced in a scratch repo: with `refs/remotes/origin/feature` at HEAD, `git log HEAD --not --remotes=origin` lists 0 commits and a full scan lists 2.
- **Lesson or rule.** When the trusted range cannot be computed, scan the full reachable history or exit 1. Never silently choose a smaller range. Where a scan depends on a range, check that the range is non-empty before reporting success.

## P15. A gate reads its config from the trusted ref, not the PR checkout

- **What happened.** The gitleaks step read `.gitleaks.toml` from the PR checkout, so a PR could add permissive rules or allowlists next to a secret. A PR-added `.gitleaksignore` would suppress its own leak. Ruff could be switched off by a PR's ruff config.
- **Origin.** Sourcery High `PRRT_kwDOUrokqs6yfRk1` and Cubic P1 `PRRT_kwDOUrokqs6yfTca` (both resolved by `abb176b`). Cubic P1 `PRRT_kwDOUrokqs6ypygj` on `.gitleaksignore` (resolved by `1cdfef8`). Ruff `--isolated` and `--ignore-noqa` (`2ba7927`).
- **Lesson or rule.** Read every gate's config from the base ref, or ignore the PR's copy. Turn off config discovery (`--config`, `--isolated`). Delete any PR-supplied ignore file before the scan. An inline `# noqa` or `gitleaks:allow` comment is not a configuration.

## P16. Match every extension the platform accepts

- **What happened.** The actionlint step globbed `*.yml` only, so `.yaml` workflows were never checked by actionlint or ShellCheck. GitHub accepts both extensions.
- **Origin.** Sourcery Medium `PRRT_kwDOUrokqs6yfRk8` and Cubic P2 `PRRT_kwDOUrokqs6yfTcn`. Both resolved by `1cdfef8`, which uses `-name '*.yml' -o -name '*.yaml'`.
- **Lesson or rule.** For a gate, list every extension the tool or platform accepts before writing the glob. A glob that matches one of two valid extensions skips the other without an error.

## P17. Keep one concern in one PR

- **What happened.** PR 117 is a lint-gate PR, but its branch carried five commits for the real-browser latency workflow and its summarizer: `c8a7d08`, `5526954`, `673b34b`, `74dea50` and `1ad8df8`. Their review threads were about latency code, not about the lint gates.
- **Origin.** The five commits (`git log --oneline 2ba7927..HEAD` on `ci/lint-workflows`, before the revert). The revert commit `b7c3eca` removes them and restores the lint-only diff against master.
- **Lesson or rule.** Before a PR is pushed, compare `git diff --stat origin/master...HEAD` with the PR title. Move any unrelated commit to its own branch first. A branch that carries two concerns needs two reviews.

## P18. A comment must not claim more than the code enforces

- **What happened.** The real-browser workflow comment said the signing key stayed out of argv, which read as a stronger protection than the code gave. The key was still in the Node process environment. Cubic P3 `PRRT_kwDOUrokqs6yxxZJ` (resolved) asked for the claim to be narrowed.
- **Origin.** Cubic P3 thread on `real-browser-latency.yml`. Commit `1ad8df8` narrowed the claim; that file is removed from the lint branch by `b7c3eca`.
- **Lesson or rule.** State a guarantee in a comment only where the code gives it, and state the limit next to it. A reviewer reads the comment as a claim.

## P19. A test gate must count passes, not only the exit code

- **What happened.** An empty explicit test file passes under `node --test`. The CI step could therefore report success after the summarizer's tests were emptied, with exit 0.
- **Origin.** Cubic P2 `PRRT_kwDOUrokqs6yxKrU` on `.github/workflows/ci.yml` (resolved). Commit `fcb682b` makes the step require at least 22 passing tests and zero failures.
- **Lesson or rule.** A test step that can pass with zero tests must set a minimum pass count and fail below it. An exit code alone does not show that any test ran.

## P20. A finite number can serialise as null after rounding

- **What happened.** The summarizer rounded with `Math.round(v * 10) / 10`. Multiplying by 10 first overflows values near `Number.MAX_VALUE` to `Infinity`. `JSON.stringify` writes `Infinity` as `null`. The run exited 0 and wrote `null` metrics. Reproduced on the pre-fix head `b3cc6be` with a browsertime input of 1e308.
- **Origin.** Cubic P2 `PRRT_kwDOUrokqs6yxKrf` on `scripts/latency/summarize-browsertime.mjs` (open at triage). Fixed in `393919e`, with the new test "exits 1 and writes nothing when a finite metric overflows during rounding".
- **Lesson or rule.** After an arithmetic step that can overflow, check `Number.isFinite` on the value that is written, not only on the input. A check on the input proves nothing about the output.

## P21. Cleanup must cover a failure after the first write

- **What happened.** The summarizer cleared old output at startup, but it did not clear output when a write failed partway. With the second `writeFileSync` made to throw ENOSPC, the run exited 1 and left `expanpress-home.json` on disk, which contradicted the header's promise. Reproduced on `b3cc6be`.
- **Origin.** Cubic P2 `PRRT_kwDOUrokqs6yxKrq` on `scripts/latency/summarize-browsertime.mjs` (open at triage). Fixed in `393919e`: a write failure removes every expected output before exit 1.
- **Lesson or rule.** If a run promises no partial output, the cleanup must run on every failure path after the first write, not only before the run starts.

## P22. Check that a failure fixture fails where the test says it does

- **What happened.** A repro of the write-failure case put a directory at a summary's output path. The run stopped at startup with `ERR_FS_EISDIR` from `rmSync`, before any write. That fixture would not have tested partial output at all. The shipped test injects ENOSPC on the second write with a preload module (`--import`), and the red run showed it failing before the fix.
- **Origin.** The scratch repro on `b3cc6be`, and the red-then-green run of the two new tests in `393919e` (22 pass and 2 fail before the fix; 24 pass after it).
- **Lesson or rule.** Before a failure test is trusted, check that the failure is raised at the step it targets. Read the stack or the message of the red run. A fixture that fails earlier proves nothing about the later step.

## P23. Ledger `ts` is the append time; the review time goes in `ts_claimed`

- **What happened.** The backfill rows at `docs/agent_ledger.jsonl` lines 855-861 put the PR review time in `ts`. Ledger order then no longer shows when each entry was written, and the latest action is ambiguous.
- **Origin.** Cubic P2 `PRRT_kwDOUrokqs6yyS82` on `docs/agent_ledger.jsonl` line 855 (open at triage). Fixed by appending a corrective row with `ts` set to the append time and `ts_claimed` set to the historical time. Existing lines are not edited.
- **Lesson or rule.** Set `ts` with `date -u` at the moment of the append. Put any historical or claimed time in `ts_claimed` only. Never edit a ledger line to correct it; append a row that says what changed.

## P24. A hook that cannot identify its repo must fail closed (PR #165 F1)

- **What happened.** The commit-guard hook ran `RUNTIME_COMMON="$(git rev-parse ... 2>/dev/null || true)"` and then `[ ... ] || exit 0`. When the lookup failed, the value was empty, the comparison failed, and the hook exited 0 without running the guard. The PR merged on 2026-11-24.
- **Origin.** Cubic review of PR #165, pasted 2026-12-01, finding F1 (P1). Bot comment IDs were not available in the paste.
- **Lesson or rule.** A check that cannot identify its target must exit nonzero. Test the failure path with a marker file that proves the guarded step did not run. Qa-intel rule `lessons-20261201-shell-substitution-fail-open` flags the pattern.

## P25. Never put an install-time path inside single quotes in generated shell (PR #165 F2)

- **What happened.** The generated hook pasted `'$INSTALL_COMMON'` and `'$FALLBACK_REPO'` between single quotes. A path with an apostrophe ends the literal, and the rest of the path is parsed as shell.
- **Origin.** Cubic P1 on PR #165 (F2, pasted 2026-12-01).
- **Lesson or rule.** Escape values for POSIX sh (replace each `'` with `'\''`), or resolve the value at run time. Test an install path containing an apostrophe and a space. Qa-intel rule `lessons-20261201-generated-shell-single-quote-interpolation` flags the pattern.

## P26. The parent of git's common dir is not the checkout root (PR #165 F3)

- **What happened.** The installer and `scripts/jev.py` both took `dirname` or `.parent` of the git common dir as the main checkout. With an external git dir (`git init --separate-git-dir`) that parent is not the checkout, so the fallback `.env` and guard paths point at the wrong place.
- **Origin.** Cubic P2 on PR #165 (F3, pasted 2026-12-01).
- **Lesson or rule.** Resolve a checkout from `git worktree list --porcelain` or `git rev-parse --show-toplevel` and verify it is a working tree containing the target file (under `--separate-git-dir`, the first `worktree list` entry can name the git metadata directory itself). Test a linked sparse checkout excluding the guarded script with an external git dir. Qa-intel rule `lessons-20261201-common-dir-parent-as-checkout` flags the pattern.

## P27. A hook that runs the working-tree guard can be weakened by the commit it checks (PR #165 follow-up)

- **What happened.** The installed hook runs `scripts/commit_guard.py` from the working tree. A staged change to the guard can therefore change the rules that judge that same commit.
- **Origin.** Review of the follow-up fix for PR #165, 2026-12-01. Found by the fix agent. The fix is a design decision and is tracked as open.
- **Lesson or rule.** A gate must not be editable by the change it judges. Run the guard from a copy the commit cannot change (HEAD or the installed copy), and say which one in the hook header.

## P28. A personal-data column needs its retention and erasure path in the same change (PR #167 F2)

- **What happened.** The sale-contact migration stored plaintext buyer email. Its own comment said privacy had to be settled before production. The migration had no purge, no erasure path and no retention window.
- **Origin.** Cubic P1 on PR #167 (F2, pasted 2026-12-01). The retention decision is recorded in the private ADRs.
- **Lesson or rule.** A table that holds personal data ships with its end date in the same migration: a purge mechanism and an erasure path. Qa-intel rule `lessons-20261201-pii-column-without-retention` flags a PII column with no delete, purge or erasure code. A retention comment does not count.

## P29. A shape check does not prove the relation between two stored values (PR #167 F1)

- **What happened.** The sale-contact write checked that `email_hash` was 64 characters. The documented rule is that it equals the order's `email_hash`. The duplicate-sale path upserted the incoming hash without comparing it. The test used `"a".repeat(64)` for a real email, so it proved length, not the relation.
- **Origin.** Cubic P1 on PR #167 (F1, pasted 2026-12-01).
- **Lesson or rule.** When a stored value must agree with another row, check the relation at the write boundary on both the first and the duplicate path. Test a mismatch and a replay with changed data.

## P30. Persist the parent record before the child, and make the child retryable (PR #167 F4)

- **What happened.** The contact row was written before the sale. If the sale write failed, the contact stayed behind with no order: orphan personal data, and a retry repeated the partial write.
- **Origin.** Cubic P2 on PR #167 (F4, pasted 2026-12-01).
- **Lesson or rule.** Write the record that must exist first, then the derived row. A failure on the derived row returns a retryable error, so the provider retries an idempotent write. Test a failure at each step.

## P31. A catch that returns an empty value hides the failure a test is meant to show (PR #167 tests)

- **What happened.** Two test helpers wrapped `readFileSync` in `try { ... } catch { return [] }`. Any read error, such as a permission error, became an empty ledger. The test then passed for the wrong reason.
- **Origin.** Qa-intel rule `catch-returns-empty` (PR #129 cubic P2, applied to test helpers on 2026-12-01).
- **Lesson or rule.** Catch only the expected error code (`ENOENT` for a missing file). Rethrow everything else, normalised to an `Error`. Check the workflow trigger contract with a test, not only with the diff hunk (PR #166: the verified full `on:` block showed `workflow_dispatch` and no `schedule`).

## P32. Money in two currencies has no order (PR #208, #220, #221)

- **What happened.** Refund notices of one sale were ordered by the number alone, so a smaller figure in another currency could win. A sale whose currency was not recorded was judged partial. A notice in a third currency was dropped because a clearer notice was preferred first.
- **Origin.** Founder's review, cubic and CodeRabbit on PR #221; EXPAN-TL's audit item 208 A1.
- **Lesson or rule.** Compare currencies before amounts, and before any early return. Judge all notices of a refund together: comparing them two at a time dropped a currency that a third notice agreed with. When they differ, the answer is unknown: keep the link, report it. Test every row order. Vector V15, rule `lessons-20261224-amount-ordered-without-currency`.

## P33. A failed write was hidden before a final refusal (PR #219)

- **What happened.** The buyer's contact was saved inside the catch of a failed delivery. When that save failed as well, it was only logged and the final 422 was answered. The provider does not retry a 422, so the contact was lost.
- **Origin.** Cubic on PR #219, after both sessions had passed it.
- **Lesson or rule.** Ask of every catch: if this step fails, who tries again? A failure nobody retries must turn the answer into a retryable one. Vectors V3 and V12, rule `lessons-20261224-write-failure-hidden-before-rethrow`.

## P34. An early return skipped the check the normal path has (PR #220)

- **What happened.** A refund for a sale already marked as refunded returned early, before the check that two providers can share a sale id. The other provider's buyer could lose the link.
- **Origin.** Cubic on PR #220. The reviewing session had already given a pass and withdrew it.
- **Lesson or rule.** For each early return, list the checks below it and say why each one is not needed. Vector V17. No scan rule: it depends on meaning.

## P35. An unreadable privacy switch kept collecting (PR #219, #221)

- **What happened.** The text "false" in the setting that saves buyer emails was not a boolean, so the code used the default, which was on.
- **Origin.** Founder's review of PR #219.
- **Lesson or rule.** A default is for a missing value. An unreadable value of a personal-data switch means off, and is reported. Vector V3, rule `lessons-20261224-unreadable-privacy-switch`.

## P36. The age of a remembered entry was read from the system clock (PR #218)

- **What happened.** A shared checkout and the error-report limiter measured age with `Date.now()`. A clock set back would keep the old checkout, or mute the reports.
- **Origin.** Founder's review of PR #218. The new rule then found the second place, `web/src/lib/download-faults.ts`, which no reviewer had named.
- **Lesson or rule.** Use `performance.now()` for ages inside one process. Rule `lessons-20261224-wall-clock-cache-age`.

## P37. A public page made provider objects and error reports without a limit (PR #206, #218)

- **What happened.** Each request to the checkout created a new checkout at the provider and could send its own error event. Repeated requests could use up the provider's quota and hide real faults.
- **Origin.** Ultrareview findings 3 and 4 on PR #206.
- **Lesson or rule.** On a public route, count what one request creates outside our own process. Share it, limit it, and let the memory that does so shrink. No scan rule: the cost is outside our code.

## P38. A mark shared by all buyers was treated as one buyer's consent (PR #218)

- **What happened.** One checkout is shared by every buyer of a product, and its consent mark comes back on each sale. The mark says the page asked, not that this buyer agreed. A checkout per request has the same limit, because the link can be passed on.
- **Origin.** Founder's review of PR #218; ADR 0113.
- **Lesson or rule.** Proof of consent must come from the person it is about. The first mailing asks each buyer to confirm by email. Vector V16. No scan rule.

## P39. The page offered a provider the route would refuse (PR #213)

- **What happened.** The checkout page and the checkout route judged a provider's credentials separately. The page could offer one the route refused. The test always used valid credentials, so it could not see the difference.
- **Origin.** Audit item F213-01. Not reachable while only one provider is on; it must be fixed before a second one.
- **Lesson or rule.** Filter once and give both the same list. A test that two parts agree must include the inputs on which they could differ. Vectors V17 and V10.

## P40. A scheduled job needs one fixed id and a proof run (PR #214)

- **What happened.** The command that registers the daily deletion had a fixed schedule id, so a second run could not add a second schedule. But after a stop halfway, a rerun found the schedule and skipped the test delivery.
- **Origin.** Review of PR #214.
- **Lesson or rule.** Give the schedule a fixed id from the registry, and make every rerun prove one delivery. Vector V14.

## P41. A setting that no code can honour (PR #214)

- **What happened.** The path of a route was a setting, although a route file's path is fixed when the site is built. Changing the setting would only have broken the job.
- **Origin.** Review of PR #214.
- **Lesson or rule.** "No hard-coding" is for values that can change without a build. Before adding a setting, change it in a test and see the behaviour change. Vector V7.

## P42. A test passed because of leaked state or a kind fake (PR #216 to #221)

- **What happened.** Shared counters and switches stayed set from the test before. A fake `upsert` ignored its options, so a wrong conflict key would still pass. The retry after "email sent, contact not saved" was tested with mocks only.
- **Origin.** Audit items 208 A4 and 204 F5, and the founder's review of PR #219.
- **Lesson or rule.** Reset every shared fake before each test. A fake must refuse what the real service refuses. Test money and personal-data retries on a real database (PGlite). Vector V18.

## P43. A rule that can never fire looks like protection (this change)

- **What happened.** A rule was drafted for PR #205's finding that the list of accepted exceptions is written in place. The scanner skips its own files, and only those write that list, so the rule could not fire. The six other drafts were then run on the old versions: two never matched a mistake we had made, and two missed the real shape of theirs. The first two were dropped and the other two rewritten.
- **Origin.** Full scan of `main` with the draft rules, then a run on the old versions of PRs #214 to #220, 2026-12-24.
- **Lesson or rule.** Before keeping a rule, run it on the code that had the mistake. If it stays silent, fix the rule or drop it. Vector V10. The write itself is fixed by its own change, with tests.

## P44. Documentation promised more than the code does (PR #202, #211, #217)

- **What happened.** ADR 0078 said a manual check was enforced. A comment claimed a stack trace could never hold withheld text. An amendment said finished work was not on `main`.
- **Origin.** Audit items 202 F-05, 211 F1 and 217 F8.
- **Lesson or rule.** Write "the code refuses" only with a test to point to; otherwise name the person who checks. Vector V1. See P18.

## P45. A pass by reading missed what a second kind of reviewer saw (PR #219, #220)

- **What happened.** Both sessions passed two payment changes from the diff. A bot then found a real fault in each.
- **Origin.** Cubic on PRs #219 and #220.
- **Lesson or rule.** For code on the paid path, wait for the bot review to finish before merging, also when it is not a required check. Read the functions around the change, not only the diff.

## P46. A decision was postponed after the founder had made it (PR #219)

- **What happened.** The founder had said to save buyer emails. The switch was left off until after the provider's approval, on the agent's own view.
- **Origin.** Founder, 2026-12-24.
- **Lesson or rule.** A founder's decision is carried out. A concern is raised at once, with a reason, and does not turn into a silent delay.

## P47. The newest row was read without saying whose (PR #226)

- **What happened.** The signer's name came from the newest C1 consent of the book. With two users of one creator, the agreement could carry the other user's name. Six reviews passed it.
- **Origin.** Cubic on PR #226.
- **Lesson or rule.** A question about a person names that person in the query. Rule `lessons-20261225-latest-row-without-actor`. Vector V19.

## P48. A new table the API could not see, twice (PR #204, #232)

- **What happened.** Two migrations made a table without telling the API to reload its cache. The first also gave the server no explicit right.
- **Origin.** Cubic on PRs #204 and #232.
- **Lesson or rule.** The second time a fault comes back it becomes a check. Rule `lessons-20261225-api-table-not-ready`. Vector V14.

## P49. The words of an error decided whether a delivery was dropped (PR #235)

- **What happened.** Any error text with "validation failed" got a final 400. A database fault with those words would have been dropped.
- **Origin.** Review of PR #235.
- **Lesson or rule.** Decide on a class or a code. Rule `lessons-20261225-error-text-decides-status`. Vector V3.

## P50. A late job could replace a signed file (PR #235)

- **What happened.** The upload of the signed PDF was allowed to overwrite. A second run could change the file after its hash was on record.
- **Origin.** Review of PR #235.
- **Lesson or rule.** Evidence is created once. Rule `lessons-20261225-stored-file-overwrite`. Vector V12.

## P51. Tests that nobody ran (PR #226 and this change)

- **What happened.** A new test lay outside every pattern of the runner. The check made for it then found four Python test files that no CI step had ever run. They passed on our machines, and CI runs them now. The first CI run failed one: a very deeply nested manifest was refused with the wrong reason, because the script left the limit to Python, and Python 3.14 goes by the size of the machine's stack. The script has its own limit now.
- **Origin.** The audit prompt on PR #226; `scripts/__tests__/every-test-is-run.test.ts`.
- **Lesson or rule.** A test counts only when a runner collects it. The check fails on any test file that nothing runs. Vector V10.

## P52. The reviewer named the right file and could not open it (PR #231 to #236)

- **What happened.** Six review chats needed 67 follow-up questions. In five of them the answer was mostly "that file is not in this pull request". Several "gaps" were already closed in a file the reviewer could not see.
- **Origin.** The founder's review chats of 2026-12-25.
- **Lesson or rule.** Give the reviewer the text, not only the names. `scripts/review/review_context.ts --bundle` writes both.

## P53. A check that read SQL as text missed what the migration runs (PR #237)

- **What happened.** The context script and the API table rule removed every text between two `$$`, so a key added in a DO block was invisible and correct code got a false `!!`. A grant inside a function body counted as given. The keys of `delivery_sends`, and three of `products`, were not seen.
- **Origin.** An independent review of PR #237 with the version 3 prompt, on 2026-12-26. The author's own review had passed it.
- **Lesson or rule.** Use `executedSql()` for every check that reads a migration: DO blocks count, function bodies and strings do not. After a change to such a reader, compare its result over all migrations with the old one.

## P54. A race was found, and nobody said what it costs (PR #277)

- **What happened.** An outside review found that a purchase can land while the daily purge clears an old sale. The race is real. The report gave it a level but not the harm, which is the expired links of that buyer; a lock would have made buyers wait.
- **Origin.** cubic with the version 4 prompt, run by the founder on 2026-12-27, and his follow-up questions: which test covers it, which lock or constraint stops it, does the writer of the other row take the same lock.
- **Lesson or rule.** Rule `SqlAbsenceCheckWithoutLockRule`: a function that changes rows because another row is absent takes a lock or states the race ("-- No lock: ..."), in the function or right before it. The first version of the rule read the raw text, against P53: one note silenced the whole file, and a block comment counted as a lock. Reviewers found it, and then three ways around the first repair, which changed the text before the shared scanner read it; the repair belongs in the scanner (PR #280). The review asks four things of every such finding: what stops it, does the other side take part, which test would fail, what does it cost and who repairs it.

## P55. One random try stood for every page (PR #276)

- **What happened.** The launch marked three random pages of a book to prove that any buyer's copy can be made. A buyer's key can choose another page. In the same change, unapproved bytes were opened before their SHA-256 was compared, an empty entry counted as a tag, and any 64 hex digits counted as our own code.
- **Origin.** cubic and CodeRabbit on PR #276, 2026-12-26 and 27. Two of the four were in the fix for the first.
- **Lesson or rule.** Depends on meaning, so it goes into the prompt: does a check cover every value the later use can take, is input proven before it is parsed, does "present" also mean "not empty", and is our own mark told apart from text that looks like it. A fix is reviewed like new code.

## P56. The test table never held the main case (PR #306)

- **What happened.** A table of 17 generated combinations covered every pair of values, and no row was the normal one: a named link source, Whop answers, room is free. In every row where a source was named, something else failed. A second table of 288 rows had the same hole. Looking back, nine of our seventeen tables about money, signing and delivery lacked their main case, the checkout among them. All nine cases passed once they were tested.
- **Origin.** CodeRabbit on PR #306, 2026-12-30. Two reviews with the version 5 prompt did not see it on the first commit; the third did.
- **Lesson or rule.** Pairs are not cases. Each model names its main case in a line `# main:`, and `scripts/__tests__/pairwise-main-case.test.ts` fails when no row matches it. Seventeen older tables outside this list do not name theirs yet; the list in that test may only get shorter.

## P57. Two shapes our own engine did not know (PR #306)

- **What happened.** (a) `expect(calls.every(…)).toBe(true)` stayed green although nothing had been reported, because every() of an empty list is true. (b) The name of the consent key comes from a setting and shared one object with `reference_id` and `product_id`; a setting with one of those names would have replaced the buyer's consent. The engine said "no new issues" on every commit, because no rule knew either shape.
- **Origin.** AGY found (a) and CodeRabbit (b) on PR #306, 2026-12-30.
- **Lesson or rule.** Rules `lessons-20261230-every-on-possibly-empty-list` and `lessons-20261230-setting-key-can-overwrite`. On their first run over the repository they found seven more tests of shape (a), which now state the count, and the same fault (b) in Paddle's two names, which the settings refuse now. A clean engine means that no known shape was found, not that the change is right.

## How the review learns (2026-12-25)

1. Every serious finding goes into `review_cases.jsonl` with the commit that had it and a class. Of the 86 from PRs #200 to #234, 21 fit the five classes "fencing, idempotency, credential mode, test harness, bounded work". The largest classes are others: money, the shape of input, and faults in our own checks. One reader sorted them, so read the numbers as an estimate.
2. A fault that has a fixed shape becomes a rule, a test or a line in the context block. It must fire on the old commit before it is kept.
3. A fault that depends on meaning becomes one line in the review prompt, only if no line there covers it.
4. A change to the prompt is measured with `scripts/lessons/review_exam.ts` on ten old faults: how many are found, and how many are still reported on the merged code. A version that does not do better is not adopted.
