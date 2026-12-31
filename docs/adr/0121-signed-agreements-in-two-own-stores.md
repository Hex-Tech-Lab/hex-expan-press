# 0121 — Signed agreements are kept in two stores of our own, and the creator downloads them from us

**Status:** Accepted (founder, 2026-12-31)
**Date:** 2026-12-31

## Context

The e-signature provider is young, and nothing promises that its records outlive it. Since ADR 0058 the signed PDF is read from the
provider as soon as it is signed and stored in our private bucket `consents`, with its fingerprint in the consent. Two things were missing:

- That bucket is the only copy of our own. The database and the bucket are with the same company.
- The creator got the signed PDF only by the provider's email, and nothing on our site gave it to them.

## Decision

1. Every signed agreement is kept twice: in the bucket `consents` (Supabase) and in a private bucket at Cloudflare R2 with a key of its own
   (`R2_AGREEMENTS_ACCESS_KEY_ID`, `R2_AGREEMENTS_SECRET_ACCESS_KEY`, `R2_AGREEMENTS_BUCKET_NAME`, with the shared `R2_ACCOUNT_ID`). The keys of
   the books and of the buyers' copies are never used instead.
2. The second copy is made right after the consent is stored. A fault there is reported and never costs the signature.
3. The daily e-sign check reads both copies of every signed agreement and compares each with the recorded fingerprint. It makes a missing
   second copy. A file with other bytes, or a missing first copy, is reported and repaired by hand: nothing is ever replaced or deleted.
4. The creator downloads the agreement from our site (`/creator/consents/agreement`), from R2 first and from Supabase second. Only the PDF
   with the recorded fingerprint is handed out. It is the agreement
   the pages call signed, by the same rule for the chain of consents: a signature that arrived late or was made in test mode can be newer and
   still retired. When none counts, the newest one the creator gave is handed out, because it is theirs.
5. The provider's own storage and its email are extras. No promise of ours stands on them.

## Consequences / Tradeoffs

- Losing the provider, or one of the two stores, loses no agreement that is signed and stored. Between the signature and the first
  storing there is still only the provider's copy: usually less than a minute, at most until the next daily check when a message was missed.
- Which agreement belongs to whom stands in the database (`consents`, `esign_envelopes`). It is not copied here; it needs the
  database's own backup.
- The daily check reads every agreement each day. At the present size that is little. A run that ends at its budget is reported.
- Before the first real creator: the bucket, its key and the four values on LIVE. Without them the first signature is still stored, and the
  fault is reported.
- Not yet seen with a really signed PDF: that the provider's final file holds its record of the signing (who, when, address). To be
  looked at with the first signed test agreement.

## Alternatives considered

- Copying the bucket with the sync script of the books (ADR 0063). It replaces a changed copy, which is right for books and wrong for proof.
- A signed address to the store for the download. The fingerprint could then not be compared before the file is handed out.

## Verification

`src/use_cases/__tests__/keep_signed_agreements.test.ts` runs every combination of the states of both stores for the check, the copy and
the download.
