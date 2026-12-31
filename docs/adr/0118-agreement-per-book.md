# 0118 — Each book has its own agreement PDF, and the signed share is the booked share

**Status:** Accepted (the founder chose the agreement and the share on 2026-12-30; the design is recorded under the delegation of ADR 0101)
**Date:** 2026-12-30

## Context

The address of one agreement PDF stood in the code, for every creator and every book. The shop books one share for a book on a date
(`creator_terms`), and nothing compared it with the share in the signed PDF. No creator has signed yet.

The share now stands in a page of its own for each book, so the PDF differs from book to book.

## Decision

1. One PDF for each book. It holds the agreement and the page of that book, or the page alone when the creator has signed the agreement
   before. One signature at the end covers all of it, because the e-sign provider places the signature at one marker.
2. ExpanPress signs the PDF before it is sent. The creator signs last, so the shop needs no second signer.
3. The table `product_agreements` names the PDF, its SHA-256, its title and the share. `scripts/ops/record_agreement.ts` writes it. Without a
   row nothing is sent, and the creator is told that we are still preparing the agreement.
4. The PDF is sent only when it has the recorded SHA-256.
5. The SHA-256 and the share are kept with each envelope, in `esign_envelopes`, whose rows never change. The database stores only a
   request for the agreement recorded at that moment, and a request is stored before it is sent.
6. `revenue_agreement_state` refuses an agreement that is not the recorded PDF with the recorded share, or whose share is not the share in `creator_terms`.
   Checkout, the launch command and the database gate all ask it, so such a book is not sold.
7. A sale is booked with the share in force when it is paid, which can be long after the checkout asked. So `creator_terms` takes no
   share other than the signed one, also not with a date in the future, and a later share written before the signature stops the sale. The
   rows of a signed book are not deleted or moved to another book or date, because an older share would then count again; a wrong later
   share is corrected in its own row. The rule stands in the database, because the payment notice comes after the money: refusing there
   would leave a buyer without a book.
8. An earlier request is opened again only when it has the same PDF and share. The operator script refuses to record another PDF or share
   when an earlier contract was sent or signed: only the e-sign provider knows whether it is still open. `--replace` goes on after that look.

## Consequences / Tradeoffs

- A share that changes with promotion or sales cannot be booked. The page of a book must name one share.
- A person types the share from the PDF. A typing error stops sales when it differs from `creator_terms`; the same error in both places
  is not found by the machine.
- To change a share or the PDF of a book on sale: record the new PDF (`--replace`), the creator signs, then the new share is written. From
  the first step to the last the book is not sold.
- The migration must be applied before the code. Agreements signed without a recorded share open no sale; there are none.
- `ESIGN_REVENUE_SPLIT_DOCUMENT_PATH` is gone.

## Sources

- The founder's decision of 2026-12-30 (private register); the comparison of the agreement with the shop is kept there too.
- `src/adapters/esign/firma.adapter.ts` (one signature marker), migration `20261230120000_agreement_per_book.sql`
