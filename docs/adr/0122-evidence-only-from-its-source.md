# 0122 — Evidence is written only by the one who can know it

**Status:** Accepted
**Date:** 2027-01-02
**Superseded-by:** —

## Context

A review of the whole signing path (ultra review 1, pull request 311) found evidence fields that could hold something untrue:

- A signed-in creator could call `submit_consent` directly and name any IP address and browser for consents C1 and C2.
- For the publishing agreement (C3) we stored the address and browser of the e-signature provider's server as if they were the signer's.
- An answer could have any length, and a choice the question does not offer. Answers can never be deleted.
- One agreement that the provider did not have any more made the daily check fail every day for two weeks. A real missed signature would
  have been lost among the false alarms.

## Decision

1. The server records C1 and C2 with its own key, for the person of the verified session, with the address and browser of that request. When
   anybody else writes a consent, the database leaves both fields empty. The consent stays valid.
2. For C3 both fields stay empty. The signer's origin stands in the provider's audit trail.
3. The database takes an answer of at most 10000 characters, and a choice only when the question offers it. The page has the same limit, and
   a test compares the two.
4. The daily check leaves out agreements made with the other kind of key (test or live). Live agreements behind a test key are reported as
   an error. A 404 Not Found from the provider is reported, for a live agreement as an error, and does not fail the run: a new try at once
   does not help, neither when the agreement was deleted nor when our address or key is wrong. A completion job for an agreement of the
   other kind of key is refused for good, unless it is recorded already.

## Consequences / Tradeoffs

- An empty field says "not known". Older rows are not changed: on LIVE they belong to two test accounts.
- Older code still signs on the new database, with both fields empty. So the migration may come before the code, and the way back stays open.
- When the key is set to the wrong kind by mistake, signatures of that time are not recorded at once. After the correction the daily check
  finds them, for the days of its window.
- A completion job no longer names the sender of the message. When the code is put back while such a job waits, the older code refuses it,
  and the next daily check queues it again.

## Alternatives considered

- Taking the right to call `submit_consent` from signed-in users. Cleaner, but older code could then not sign at all.
- Reading the address in the database from the request. The request comes from our server, so it would be our server's address.

## Verification

`web/src/lib/__tests__/evidence-inputs.sql.test.ts` runs the real functions with migration `20270102090000_evidence_and_answer_inputs.sql`.

## Sources

- Ultra review 1 of pull request 311 (points 2, 4 and 6 to 9: who can write evidence, what an answer may hold, the daily check)
- `docs/adr/0121-signed-agreements-in-two-own-stores.md` (the provider's signing record and our own copies of the signed PDF)
