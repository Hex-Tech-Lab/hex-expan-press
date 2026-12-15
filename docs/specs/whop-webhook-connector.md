# Whop webhook connector: spec and completion criteria

**Status:** Draft for founder review (2026-12-09). Scope: Whop sandbox rail, sale and refund events. Architecture: ADR 0069 (one endpoint per provider, one secret per provider). Rail switch: ADR 0062.

The spec has four parts: the provider contract (fact, with its source), the industry norm each rule follows, the decision for this connector, and the completion checklist. The connector is done when every checklist row is ticked with evidence, not before.

## 1. Provider contract (Whop)

| # | Fact | Source |
|---|---|---|
| P1 | Endpoint is created by `POST https://api.whop.com/api/v1/webhooks` with an `events` array. Our setup script subscribes `payment.succeeded` only today. | Whop webhooks guide; `scripts/whop-sandbox-setup.ts` |
| P2 | Each endpoint has its own `ws_...` secret, used as given. | Whop webhooks guide (recipe `whop-webhook-retry-and-events`, fact 7) |
| P3 | Signature is HMAC-SHA256 over `{webhook-id}.{webhook-timestamp}.{raw body}`, sent as `webhook-signature: v1,<base64>`. Timestamp tolerance is 5 minutes. | Whop guide; Standard Webhooks spec |
| P4 | Success is a 2xx in under 5 seconds. Every other result, including a 4xx, is a failed attempt and is retried. | Whop guide (recipe fact 1) |
| P5 | Retries: 12 after the first attempt, about 71 hours. Each retry keeps the same `webhook-id`. Delivery is at least once and unordered. | Whop guide (recipe facts 2 and 3) |
| P6 | Auto-disable: if failures continue for 72 h and 10 or more deliveries failed, Whop disables the endpoint. That stops sale fulfilment on it too. Events sent while disabled are not resent. | Whop guide (recipe fact 4) |
| P7 | Refund events are `refund.created` and `refund.updated`. Subscribing is the `events` array; no separate enablement is documented. | Whop guide (recipe fact 5) |
| P8 | Test event: `POST /api/v1/webhooks/{id}/test` with `{"event": "payment.succeeded"}`. The sample's field shape is not documented (open question to Whop). | Whop guide (recipe fact 6) |

## 2. Industry norm and our decision

| # | Norm | Decision for this connector | Why |
|---|---|---|---|
| D1 | One endpoint and one secret per provider, selected by URL (Stripe, GitHub, Shopify, Standard Webhooks). | `/api/billing/webhook/whop`, verified only by the Whop secret. ADR 0069. | Identity comes from the URL and the secret. Shared claims are not used. |
| D2 | Verify the signature before any parse, with a timestamp tolerance of 5 minutes (Standard Webhooks). | Use `unwrapWebhook` from `@whop/sdk/helpers`, which follows Standard Webhooks. A bad signature is 401 Unauthorized and writes no row. | Unauthenticated traffic must not cause writes. |
| D3 | Idempotent on the provider event (the sale id, and `webhook-id` for retries). | Sale lock key `sale:whop:<saleId>`; refund lock key `refund:whop:<saleId>`. | Retries and duplicates must not double-count. |
| D4 | Acknowledge with 2xx once an event is durably recorded or deliberately refused. Answer 4xx only when the provider should stop sending it. **Whop retries every non-2xx answer (P4), so a 4xx is not final on this rail.** | A terminal reject (malformed body, unmapped money event such as a refund notice) writes its audit row first, then answers 2xx with `{ok:false}` and a Sentry warning. If the audit write fails, answer 503 with Retry-After. | Prevents a retry chain that leads to auto-disable (P6). Recipe `whop-webhook-retry-and-events`, Solution. |
| D5 | Refund notices are recorded for manual review, never applied automatically. | Refund events go to the review queue with a 2xx answer (D4). Refund subscription is enabled only after D4 is deployed. | A refund applied without review is a money decision. |
| D6 | A switched-off rail verifies and records a delivery; it never processes a sale. | ADR 0062 item 6, unchanged. | Keeps a real sale visible without taking it. |
| D7 | Send a test event right after each subscription and record the answer. | Send `payment.succeeded` test event to the endpoint. A non-2xx on the sample is reported, not hidden, until P8 is known. | Proves route and signature, not the sale path (recipe). |

## 3. Completion checklist (every row needs evidence)

| Row | Criterion | Status on `fa961356` | Evidence / gap |
|---|---|---|---|
| C1 | Whop verifier is registered in the factory, so the endpoint can reach it. | Done | `fa961356`, `verifiers.ts` line 21; `endpoint_identity.test.ts` |
| C2 | Each provider has one endpoint; a delivery signed by another provider is refused. | Done | `endpoint_identity.test.ts` (6 tests) |
| C3 | Whop adapter verifies the signature, rejects a bad one with 401, and does not write. | Done (unit) | `whop.adapter.test.ts` "refuses a bad signature with 401" (now passing with pinned defaults) |
| C4 | A validly signed Whop sale through the real route is recorded (ledger and order write). | Done | `whop_route_e2e.test.ts`: 2 tests pass. Valid sale: 200, sale row in `orders`, delivery once. Wrong secret: 401, no order, no delivery. Delivery is stubbed (its own tests cover it). |
| C5 | Terminal rejects answer 2xx after the audit row (D4). | **Gap** | Current handler returns 400 and 422 for terminal rejects. Whop would retry them. Needs a founder decision because the change applies to every rail (see section 4). |
| C6 | Refund notices are recorded for review, not applied (D5). | Partial | Adapter returns 422 for refund events; the answer is the C5 gap. |
| C7 | Refund events subscribed on the endpoint. | **Not done** | Setup script subscribes `payment.succeeded` only. Subscribe after C5 ships. |
| C8 | Test event sent after subscription, answer recorded (D7). | **Not done** | Needs the deployed endpoint and sandbox credentials. Requires the founder's go (creates a webhook endpoint at the provider). |
| C9 | The Whop sale payload shape is confirmed against Whop's docs, not against our own fixture. | **Open** | Recipe fact 6: the sample shape is undocumented. Question 4 in `docs/ops/whop-questionnaire-draft-2026-12-06.md`. |
| C10 | Switched-off rail records a verified Whop delivery and never processes it (D6). | Done (by ADR 0062 tests) | `switched_off_manual_review.test.ts` (Polar path); Whop path not yet covered. |

## 4. Decisions needed from the founder

1. C5 (D4). Recommendation: answer 2xx after the audit row for terminal rejects on every rail, as the recipe requires for Whop, Paddle and Creem. Why yes: stops Whop's retry chain (P4, P6) and matches the other two rails' retry rules. Why no: changes the answer code for existing tests on every rail (about 30 assertions) and changes what a provider's dashboard shows. Industry norm: acknowledge receipt with 2xx once the event is stored, then process or review it separately.
2. C7 and C8. Recommendation: subscribe refund events and send the test event only after C5 is deployed. Creating or changing the endpoint at Whop needs the founder's explicit go.

## 5. Definition of done

The connector is done when C1 to C10 are each Done with evidence, and the founder has decided item 4.1 and item 4.2. Until then the Whop rail stays switched on only in sandbox.
