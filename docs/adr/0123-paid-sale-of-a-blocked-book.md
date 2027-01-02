# 0123 — A paid sale of a book that may not be sold is delivered and told to a person

**Status:** Accepted
**Date:** 2027-01-02
**Superseded-by:** —

## Context

A creator can withdraw a consent, an agreement can end, and a release file can change while the book is on sale. The checkout route then
refuses every new checkout. Two places did not know it:

- The checkout page still showed the form, and the buyer met the refusal only after typing an address.
- A buyer with the payment provider's page already open could still pay. The sale was booked and delivered like any other, and nobody was told.

## Decision

1. Both places ask the rule that already guards the launch, `launch_block_reason` in the database. There is no second copy of it.
2. The checkout page shows no form for a live book the rule blocks. When the rule gives no answer, the form stays: the route asks again and
   decides.
3. A paid live sale of a blocked book is booked and delivered as before, because the buyer has paid in good faith. An error names the sale,
   the book and the reason, before the sale is written. When the rule gives no answer, a warning says so. One reason stays different: a
   book without any terms row has no share to book, so that sale fails with its own error and the provider sends it again, as before.
4. Only live sales are asked about. A test product may carry terms that the launch rule refuses.

## Consequences / Tradeoffs

- Each live checkout page and each first booking of a sale reads the database twice more, for at most `payments.buyer_db_read_timeout_ms`.
- A person decides about the creator's share and a refund. Nothing of that is automatic.

## Alternatives considered

- Refusing such a sale. The money is taken, so the buyer would pay and get nothing.
- Taking the consent check of the checkout route apart and sharing it. That would be a larger change of a tested gate, for the same answer.

## Verification

`payments/test/sale_block.test.ts`, the page test of the checkout, and `src/use_cases/billing/__tests__/process_billing_webhook.test.ts`.

## Sources

- Reading of the buyer's whole path at 0455cfa8, 1 January 2027 (the two gaps)
- `docs/adr/0100-*.md` is private; the owner rule for terms is in `payments/src/terms.ts`
