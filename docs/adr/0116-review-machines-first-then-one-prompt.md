# 0116 — Review: machines first, then one measured prompt

**Status:** Accepted
**Date:** 2026-12-25
**Supersedes:** adding a line to the review prompt after each missed fault

## Context

The founder asked for one prompt to use on every pull request, and for our scanner to learn from each review without the two repeating
each other. The 86 serious bot findings on PRs #200 to #234 were sorted by class. Advice that all of them fit five classes did not hold:
21 do. Six review chats on PRs #231 to #236 needed 67 follow-up questions, in five of the six mostly because the reviewer could not open
a file it had named correctly.

## Decision

1. **Machines first.** A fault with a fixed shape becomes a scanner rule, a test, or a line of the context block. It must fire on the
   old commit that had the fault. The prompt lists these checks so that a reviewer does not repeat them.
2. **The reviewer gets the text.** `scripts/review/review_context.ts` prints a REVIEW_CONTEXT block for the pull request and, with
   `--bundle`, writes one file with the unchanged code that the change depends on.
3. **One prompt.** Version 3 stands in the agents' channel, `channel/prompts/adversarial-audit.md`. It keeps every vector of version 2.
4. **Changes are measured.** `scripts/lessons/review_exam.ts` scores a prompt on ten old faults, for finds and for false alarms.
   A new version is kept only when it does better. **Not done yet:** version 3 has no score, and neither has version 2.
5. **Every serious finding is recorded** in `docs/lessons/review_cases.jsonl` with its commit, its class and what catches it now.

## Consequences / Tradeoffs

- The classes were set by one reader, so the shares are estimates.
- The scoring matches text. A fault described in other words counts as missed, so the misses are read by hand.
- The bundle stops at 250,000 characters and names what it left out.
- Three scanner rules read one file at a time. A reviewed exception goes into the baseline with a reason.

## Sources

- `docs/lessons/PROJECT_LESSONS_HEX_EXPAN.md` P47 to P52
- `docs/lessons/review_cases.jsonl`
