# 0079 — Checkout consent gate without the service-role key (proposed)

**Status:** Proposed (draft, not accepted). Option A (add the test project's secret key to `hex-pay-sandbox`) is the immediate fix for the KYC path and is not superseded by this ADR. This ADR records the more secure end state, option B, for a later decision.
**Date:** 2026-12-19
**Related:** ADR-0061 (pay-test checks 4–9), ADR-0078 (sandbox/live separation), `docs/handover/SANDBOX_GUARD_RECORD_2026-12-15.md` section 10.

## Context

The checkout route's creator gate (`checkCreatorConsents` in `web/app/api/billing/checkout/route.ts`) reads the `consents` table with the admin client. The admin client is built from `SUPABASE_SECRET_KEY` through the `getSupabaseAdmin()` seam (`web/src/lib/admin.ts`, `payments/src/supabase_admin.ts`). That key bypasses row-level security.

On `pay-test`, `hex-pay-sandbox` has no `SUPABASE_SECRET_KEY`, so the consent read fails and check 6 returns 500 (`Supabase admin client unavailable`).

The `consents` table denies client access explicitly. A public checkout cannot read it on the publishable key under RLS. So "remove the key and rely on RLS" is not available for this read as things stand.

## Decision drivers

- Keep the consent gate's behaviour identical for every product: the gate is a revenue control.
- Do not expose consent rows, document hashes or consent history to anonymous callers.
- Keep the migration reviewable and reversible.
- Land KYC first (option A), then remove the secret from the checkout path, without a rushed change.

## Options

| Option | What it changes | Trade-off |
|---|---|---|
| A. Add the test project's secret key to `hex-pay-sandbox` (Production and Preview) | Config only | Fastest. Keeps the service key on the checkout path. |
| B1. A `SECURITY DEFINER` function that returns the consent rows for one product, callable by the server on the publishable key | Migration plus route change | Still exposes consent rows to anonymous callers. Rejected. |
| B2. A `SECURITY DEFINER` function that evaluates the whole gate in SQL and returns only a verdict and a reason code, granted to the publishable role | Migration plus route change; port of the TypeScript gate into SQL | Exposes no rows. The port must match the TypeScript chain logic exactly, which the existing pairwise oracle tests can check. Recommended. |
| C. Leave check 6 blocked | Nothing | The KYC milestone waits. |

## Recommended design (B2)

1. **SQL verdict function.** `public.checkout_consent_verdict(p_product_id uuid)` returns `jsonb` with `{ allowed boolean, reason text }`. It reads `products` (release hash), `consents` (C1, C2, C3 with the chain rules) and returns no rows.
   - `SECURITY DEFINER`, with `set search_path = ''`, every object schema-qualified.
   - `REVOKE EXECUTE ... FROM PUBLIC`, `GRANT EXECUTE ... TO anon, authenticated` only for this function.
   - Read-only: no writes, no audit inserts from inside it.
2. **Route change.** `checkCreatorConsents` calls the verdict through the publishable key instead of the admin client. Reason codes map to the existing 403 and 500 responses. A transport error maps to the existing 500 path, which keeps the fail-closed behaviour.
3. **Parity.** The TypeScript chain helpers (`strictActiveConsentKinds`, `strictChainHead`, `normalizeSha256`) are the reference. The SQL port must match them on every row the pairwise oracle generates.
4. **Scope.** Only the consent gate moves. The house pin (`checkHousePin`) reads `house_release_pins` and is a separate decision. Other admin uses stay on the seam.

## Test plan

- Port the PICT oracle rows (`web/app/api/billing/checkout/__tests__/billing_consent_checkout.pairwise.test.ts`) so each row runs against the SQL verdict on a test database. Compare allowed and reason with the TypeScript result.
- Negative tests: revoked consent, superseded chain, C2 hash mismatch, missing C1 and C3, anonymous execute on `consents` still denied.
- Advisors: the new function must not appear in the `authenticated_security_definer_function_executable` lint without a recorded reason. Production today shows three such functions (`handle_available`, `submit_consent`, `submit_review_answer`), so this is an existing review item.

## Rollout

1. Land option A (the secret on `hex-pay-sandbox`) and verify check 6. Done first, separately.
2. Apply the migration to the test database. Run the oracle comparison. Founder approval required.
3. Route change behind a deploy to `hex-pay-sandbox` only. Verify checks 6 and 9.
4. Production migration and route change only after founder approval and a maintenance window, if needed.
5. Remove `SUPABASE_SECRET_KEY` from the checkout path only after step 4 is verified. The seam may stay for other routes.

## Consequences

- The service key is no longer needed on the public checkout path, which is the security win.
- The gate's logic lives in two places until the TypeScript helpers are removed. This ADR requires the parity tests to run in CI for as long as both exist.
- Adds a privileged SQL function to review. Its grants are the main risk and need explicit review.

## Open questions for the founder

- Accept B2 as the target, or stay on A for now?
- Should `checkHousePin` move with it, or stay separate?
- Is there a retention or access rule on consent evidence that the verdict function must respect?

## Addendum 2026-12-22: the real scope is the whole checkout read path

Checked against `main`:

- The admin client is built before anything else in `handleCheckout`. When it is null, the route returns 500 `Consent verification failed` at once (`web/app/api/billing/checkout/route.ts`, around line 224). So the missing `SUPABASE_SECRET_KEY` blocks every checkout on that deployment, not only the consent gate. This matches the runtime error CCT saw.
- The route reads four tables through that client:

| Read | Table | Anon can read today? | Needed for |
|---|---|---|---|
| `lookupProduct` (by slug, then id) | `products` | No (`products_read` is `to authenticated`, creator-scoped) | product, `checkout_mode`, owner, release hash |
| `checkCreatorConsents` | `consents` | No (explicit deny) | creator gate |
| `checkHousePin` | `house_release_pins` | No (service_role only) | house gate |
| rails resolution | `product_rails` | No (`product_rails_owner_read` only) | payment rails |

- `public.launch_block_reason(product, creator, release_sha)` already holds the SQL gate, and a parity test covers it (`launch-gate-sql-parity.test.ts`). The consent-verdict function can reuse it. Its grants stay closed to `anon` and `authenticated`, so a new definer wrapper is needed.

So option B is not a consent-only change. Removing the key from checkout means moving four reads. Three ways to do it:

1. One `SECURITY DEFINER` function per read, each returning only the fields checkout needs, granted to `anon`. Smallest blast radius per function, but four new definer functions to review, and each is a read surface for anonymous callers.
2. One checkout snapshot function that returns the product, rails and verdict in one call and nothing else. One review surface, but a larger function that couples four concerns.
3. Keep the key on the checkout path and remove it only from the consent read. Gives no security gain, so it does not meet the goal of this ADR.

Recommendation: option 2, with the verdict computed in SQL by reusing `launch_block_reason`. Open decision for the founder before any code.

Until that decision, option A stays the path for KYC.
