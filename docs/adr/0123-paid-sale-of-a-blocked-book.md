# 0123 — A paid sale of a blocked book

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
- What follows for such a sale is for a person to decide. Nothing of it is automatic.
- The rule is asked when the sale is booked, not for the moment of the payment. A book that was blocked and is free again by then gives no
  report, and a change in the second between the question and the booking is not seen. Both only cost a report, never a sale.
- Checkout page warnings are limited by `web/src/lib/public-report-limit.ts`, so visitors cannot flood the reports.

## Alternatives considered

- Refusing such a sale. The money is taken, so the buyer would pay and get nothing.
- Taking the consent check of the checkout route apart and sharing it. That would be a larger change of a tested gate, for the same answer.

## Verification

`payments/test/sale_block.test.ts`, the page test of the checkout, and `src/use_cases/billing/__tests__/process_billing_webhook.test.ts`.

## Sources

- Reading of the buyer's whole path at 0455cfa8, 1 January 2027 (the two gaps)
- `docs/adr/0100-*.md` is private; the owner rule for terms is in `payments/src/terms.ts`

## Amendment 1 (2027-01-02): a site that cannot deliver takes no money

A missing or malformed setting for the lock, the stored message, the mail, the short link or the address of our own links stopped a sale only
after the buyer had paid. Nothing was lost, because the provider sends its notice again, but the buyer waited and the report named no cause.

1. `deliveryGaps()` (`payments/src/delivery_gaps.ts`) names every such setting that is missing. The checkout route refuses with 503 before
   it calls a provider, and the checkout page shows no form. A book that is not for sale for its own reason keeps that answer. One error names the settings, never a value.
2. It calls no service. A key that looks right and is wrong is still found only by the first mail.
3. What a buyer's own marked copy needs (`markingSetupGaps`) is asked too while `watermark.enabled` is on: the page and the route call
   `saleSetupGaps()` (`src/use_cases/billing/sale_setup.ts`), which joins both lists. It holds for the whole site, so a book that is no
   PDF waits too until the settings are there.
4. It is silent outside a real site (`isMoneyPath`), so a developer needs none of these settings.
5. `launch_product.ts` refuses a book while the booking of real sales is off in the settings it is run with.

The price of it: one missing setting stops every sale on that site until it is there. That is meant, and the error says which one.

Found by AGY's reading of the buyer's path at 4a5b9c38 and by the rehearsal of the first LIVE evening.

## Amendment 2 (2027-01-02): the launch asks Whop what the payment link sells

A payment link names a price at Whop, and only Whop knows which product that price belongs to. A link of another book passed every check of
ours: the buyer would have paid and got no book, or another one. Until now a person compared the two.

1. `launch_product.ts` reads the price at Whop (`src/adapters/payments/whop_offer.ts`) and compares product, price, currency and that it is
   paid once. A difference, or an archived price, refuses the launch, the dry run and the check of a live book.
2. When Whop cannot be asked (no live key or live settings on this computer, no answer, a value not shown), the launch is not refused. The
   printed line says "NOT CHECKED WITH WHOP" and why, and a person compares, as before.
3. It only reads. It is asked before the files are read and again right before the book goes on sale; the printed line gives the later answer. A change at Whop after that is not
   seen; the same command, run for the live book, asks again.
