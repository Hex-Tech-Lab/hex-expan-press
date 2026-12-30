# 0119 — Whop's checkout carries the buyer's address and the link source

**Status:** Accepted
**Date:** 2026-12-30

## Context

Two things the shop knows did not reach Whop:

- The address the buyer typed twice on our checkout page. Whop asked for it again, and the book went to the address typed there.
- The link the buyer followed (`src`). Paddle receives it, Whop did not, so a sale through Whop was stored without its source.

ADR 0113 lets all buyers of a product share one Whop checkout for ten minutes, because the route is public and must not use up the
Whop quota.

## Decision

1. The address goes on the buyer's own link, `?email=<address>&email.disabled=1`. Whop then shows it and does not let it change. It is
   never part of the shared checkout.
2. The source goes into the metadata of the shared checkout as `reference_id`, the name Paddle uses. Whop copies the metadata to the
   payment, and the webhook stores it as `attribution_id`. One checkout is shared per product, rail, consent and source.
3. Only the source goes, never the click id (`dub_id`): it belongs to one buyer and could not be shared.
4. One server process keeps at most `payments.whop_source_checkouts_max` (50) checkouts with a source at a time. The source stands in
   the page address, so anyone can invent one. Past the number the sale goes on without its source, and that is reported.
5. A missing source never stops a sale: if Whop refuses or is slow, the buyer gets the plain link. A ticked consent keeps its old rule
   (the checkout answers 503 rather than drop it).

## Consequences / Tradeoffs

- A buyer who came through a named link waits for one more call to Whop, at most `whop_checkout_timeout_ms`, when nobody used that link
  in the last ten minutes.
- An order without a source means "no link known": a direct visit, a failure at Whop, or too many sources. The statement says so.
- A buyer who mistyped the address twice in the same way has to go back to our page to change it.
- Whop's page names plan links in its examples. The same parameters on the `ch_…` link of a checkout configuration are to be seen once
  on the test account before the first live sale.

## Sources

- https://docs.whop.com/manage-your-business/payment-processing/checkout-branding, "Add a known email address", read and tried on the
  Whop sandbox with a plan link on 30 December 2026: the address was filled in and locked
- `CreateCheckoutConfigurationsRequest` in the installed `@whop/sdk`: "Custom key-value metadata copied to payments and memberships"
- `web/app/api/billing/checkout/consent-carry.ts`, `src/adapters/payments/whop.adapter.ts`
