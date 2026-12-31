# 0120 — Consent C1 stands on a full set of answers, and the database keeps it so

**Status:** Accepted
**Date:** 2026-12-31

## Context

With consent C1 a creator signs that the answers about the book are true. Three things did not fit that:

- C1 could be signed while questions were still open.
- The website refuses to change an answer the creator signed for, but it asks and writes in two steps, and each person of a creator saw only
  their own answers. An older tab or a second person could pass between them.
- A question that was answered after C1 was not covered by it, and the page offered no second signature.

## Decision

1. The database takes C1 only when every shown question has an answer. A question is shown when it points to a page of the book. The rule
   stands in SQL and in `anchorPageOf`, and a test compares the two.
2. Once an answer stands under C1 in force, its question is closed: no further answer, by nobody. A question that is not shown yet takes
   no answer at all, or it could be signed for unseen.
3. Both writes take the same lock, and both times are taken under it. So the times alone say which answers a signature covers. The pages
   compare them to the microsecond, as the database does.
4. A question that is added or first answered after C1 stays open. The dashboard and the consents page then ask for the answer and for C1
   once more, and no agreement is sent before that. The new C1 replaces the old one and covers all answers.
5. Every person of a creator reads all answers about the creator's books, as with the questions and the consents.
6. The rules are triggers on the two tables, so they hold for every writer, and the two large functions stay as they are.
7. The private bucket of the agreements comes from a migration too.

## Consequences / Tradeoffs

- The sale gate does not ask about later answers. Adding a question to a book on sale must not stop its sale; the portal asks for the new C1.
- An answer the creator signed for can only be corrected by hand, with us. That is meant: the signature stands under it.
- The sale gate does not look at the wording version either. We planned that and left it out: since 20261226130000 the database takes only
  released wordings, and consents never change. Only test accounts hold older ones, and they have no agreement.

## Alternatives considered

- Changing `submit_consent` and `submit_review_answer`. The same rules in two long functions, and a direct write by the server would pass.
- Closing all questions of a book at C1. A question added later could then never be answered.

## Verification

`docs/testing/pairwise/c1_answers.model.txt`: every combination of questions, answers, earlier consents, target and person, run on the real
functions. Migration: `supabase/migrations/20261231030000_answers_and_consent_c1.sql`. Apply it before the code: without it, a second person of a creator sees the
others' answers as open. The old wordings on LIVE were read on 2026-12-31: four rows, two test accounts, no agreement.
