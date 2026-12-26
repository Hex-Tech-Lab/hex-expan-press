# 0060 — Universal Consent Enforcement at Edge and Action Boundaries

**Status:** Accepted  
**Date:** 2026-10-06  
**Supersedes:** —  
**Superseded-by:** —  

## Context

During the ARTAS v3 security sweep (Sprint 14), critical authorization bypass vectors were identified in the purchase and agreement workflows:
1. **The Checkout Route Bypass (V22):** Public buyers accessing `GET /api/billing/checkout?product=<slug>` received provider checkout URLs regardless of creator consent status. Consent validation previously resided solely within the static build/bake phase (`payments/bake_checkout.ts`). Any direct query, serverless route invocation, or deployment without a preceding bake permitted checkout execution for products lacking legally binding agreements.
2. **Server Action Prerequisite Bypass (V22):** `startPublisherAgreementAction` previously validated only consent kind `C2_release_approval` before minting a Firma publisher agreement envelope (`C3_revenue_split`). Server Actions are publicly exposed HTTP endpoints; invoking `startPublisherAgreementAction` directly allowed a creator or external caller to skip prerequisite consent `C1_data_accuracy`.
3. **Cross-Product Supersession Scope Leak:** Portal consent resolution previously evaluated supersession only within product-scoped slices, risking cases where a superseded consent row for an earlier product might improperly read as active.

Under Zero-Trust architecture, asynchronous build-time checks ("bake time") must never serve as the sole security boundary. Public endpoints and Server Actions must independently and deterministically enforce authorization and legal requirements at runtime.

## Decision

1. **Universal Runtime Consent Gate:**
   - Every public checkout route handler (`web/app/api/billing/checkout/route.ts`) must query the live database and cryptographically/logically verify the creator's complete consent chain before generating or redirecting to a payment rail URL.
   - For all commercial products, all three mandatory consent kinds—`C1_data_accuracy`, `C2_release_approval`, and `C3_revenue_split`—must possess active chain heads with decision `given`. Missing or superseded consents fail closed with `403 Forbidden`.

2. **Server Action Prerequisite Chain Enforcement:**
   - `startPublisherAgreementAction` (`web/app/creator/dashboard/actions.ts`) must verify that both `C1_data_accuracy` and `C2_release_approval` are actively `given` on the resolved primary product before invoking `createEsignEnvelopeUseCase`.
   - Any missing, refused, or superseded prerequisite consent triggers a fail-closed redirect with `?error=c2_required` and aborts envelope creation.

3. **Global Supersession Resolution Prior to Product Scoping:**
   - In `web/src/lib/consent-chain.ts`, `activeConsentKinds` must resolve the creator's *complete* supersession chain across all products first. Only candidate chain heads (un-superseded rows) are then filtered by the requested `productId`.
   - This prevents an old consent from being marked active when its successor belongs to another product.

4. **Path Traversal & Atomic Write Hardening:**
   - The `product` query parameter in `web/app/api/billing/checkout/route.ts` is strictly sanitized with `^[a-zA-Z0-9_-]{2,80}$` and rejected on directory traversal sequences (`..`, `/`, `\`).
   - `writeFileAtomicReal` in `payments/bake_checkout.ts` generates unpredictable temporary files using `randomBytes(12)` and exclusive creation flags (`wx`), eliminating predictable-PID symlink-following attacks.

## Consequences / Tradeoffs

- **Security Posture:** Completely closes the gap between static bake artifacts and dynamic runtime endpoints. Zero commercial transactions can occur without active, verified creator agreements.
- **Fail-Closed Behavior:** If Supabase is unconfigured or encounters query errors during checkout, the route fails closed with a controlled 500 error rather than allowing unverified checkouts.
- **Performance:** Checkout URL generation adds a lightweight indexed query to `products` and `consents`. With standard indexing on `products.slug` and `consents.product_id`, latency impact is sub-millisecond and acceptable for checkout initialization.
- **Standing Rule:** No public-facing API route, Server Action, or billing rail may rely solely on async bake artifacts or client assertions. Every runtime entrypoint must verify prerequisite chains at the Edge/Action boundary.

## Sources

- `web/app/api/billing/checkout/route.ts` (`SAFE_PRODUCT_RE`, `activeConsentKinds` gate)
- `web/app/api/billing/checkout/__tests__/route.test.ts` (unit tests proving 403 Forbidden on missing/refused consents and 400 on traversal)
- `web/app/creator/dashboard/actions.ts` (`startPublisherAgreementAction` verifying C1 + C2)
- `web/app/creator/dashboard/__tests__/actions.test.ts` (unit tests proving fail-closed redirection when C1 or C2 is missing/refused)
- `web/src/lib/consent-chain.ts` (creator-wide supersession resolution)
- `web/src/lib/__tests__/consent-chain.test.ts` (cross-product supersession tests)
- `payments/bake_checkout.ts` (`writeFileAtomicReal` with cryptographic random suffix)

## Amendment 1 (26 December 2026): the database checks what a creator's consent says

`submit_consent` can be called directly with a signed-in session, past the page and its rules. A trigger on new rows of `public.consents`
(`20261226130000_consent_inputs.sql`) now refuses a given C1 or C2 whose typed name is not a plausible full name, whose wording version is
not in `public.consent_wordings`, or, for C1, that carries a document fingerprint. The trigger does not
check refusals; the older input rules of `submit_consent` still apply to them. C3 is bound by `esign_envelopes`.

- **Name:** a floor under `isFullLegalName`. Each word starts with a letter, has two or more letters, and holds no digit of the plain
  keyboard, no control or format character (Unicode categories Cc and Cf) and none of the four Korean fillers. What a letter is comes from
  `pg_c_utf8`, PostgreSQL's own Unicode table (version 17 and later), so the answer does not depend on a database's locale. The names the
  page takes pass, except one with a letter newer than the server's Unicode version (15.1 in PostgreSQL 17): signing then stops with an
  error and a report. The page stays stricter: PostgreSQL also counts vowel marks, Roman numeral characters and letters in a circle as
  letters, so a direct call can pass a name made of those. A mark that shows nothing can stand inside a word that has two letters, here and
  on the page.
- **Order in production:** the migration first, then any code. A consent that arrives before the migration is recorded as today. One that
  arrives after it is the same as before for the page, which already sends v1.1, a full name and, for C1, no fingerprint. Stored
  consents are not checked again.
- **A new wording:** first a migration that adds its version, then the setting `consent.text_version`. In between, both versions are taken. The
  other way round, signing stops with an error and a report. A test fails when the version in the code has no migration. An override of
  the setting on a deployment is outside that test: check it before the migration is applied.
- **Older consents:** a new wording does not end consents already given (founder's decision of 26 December 2026). No code compares the
  version of a stored consent with the released one.

Cases: `docs/testing/pairwise/consent_inputs.model.txt`.
