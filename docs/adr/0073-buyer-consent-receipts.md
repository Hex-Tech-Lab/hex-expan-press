# 0073 — B2C buyer consent receipts before the payment redirect

**Status:** Accepted (code in PR; migration written, NOT applied)
**Date:** 2026-12-11 (decision date per founder instruction)
**Supersedes:** none (the buyer checkbox previously set `orders.buyer_email_consent` only, with no server-side receipt)
**Superseded-by:** —

## Context

Checkout sends a buyer to a payment provider (Paddle redirect or overlay, Whop redirect). Before this change the buyer's
consent was carried on the provider link (where the rail can carry it) and on the sale row, but no server-side record of the
consent existed before the redirect. GDPR Article 7(1) requires the controller to be able to demonstrate consent. No marketing
purpose may rest on a bundled or pre-ticked box.

## Decision

1. The route writes a consent receipt server-side BEFORE it returns any provider redirect or overlay payload. Each receipt holds
   the consent kind, the text version, the purposes, the sale intent id (one per checkout attempt), the product, the rail, and
   the moment of consent as UTC milliseconds. Display is Cairo time.
2. Two consents, never one bundled checkbox:
   - `buyer_notice_acceptance` (wire name `buyer_consent`): required. It gates checkout. An unchecked notice is refused
     `400 buyer_notice_required` and nothing is written. It is not marketing.
   - `marketing_optin` (wire name `buyer_marketing_optin`): optional, unchecked by default. A receipt exists only when the buyer
     ticks it. The download never depends on it.
3. A Whop checkout with no stored notice receipt is refused `409 whop_consent_not_persisted` and reported.
4. A receipt write failure refuses checkout with `503 consent_receipt_unavailable` (Retry-After from the registry) and is
   reported through `reportPaymentFault`. Checkout never continues without a receipt.
5. Text versions and purposes come from the settings registry (`delivery.buyer_notice_*`, `delivery.buyer_marketing_*`).
6. The table `public.buyer_consent_receipts` is append-only (`private.forbid_mutation`), has RLS enabled, is service-role only, and
   CHECKs that `consent_text_version` and `purposes` are non-empty. Migration: `supabase/migrations/20261211120000_buyer_consent_receipts.sql`.

## Consequences

- Migration NOT applied. Parity rule: apply to test first, then production only after the founder approves.
- The receipt is keyed by `sale_intent_id`, which is not yet passed to the provider. Linking a receipt to the later provider sale
  (webhook side) is NOT implemented. Until it is, the sale row still records `buyer_email_consent` as before.
- The required notice box is pre-ticked in the UI (existing behaviour, kept so the existing UI test still passes). Industry norm
  for a consent or notice box is unticked by default. Open decision for the founder: see the PR body.
- The browser does not block submit when the notice is unticked. The server refuses with a clear 400 message shown to the buyer.
