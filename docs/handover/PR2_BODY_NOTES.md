# PR 2 (part two) body notes

Branch `feat/checkout-buyer-params`, stacked on `feat/checkout-routing-config` at `20c78c3b` (part one final head). Merged with `--no-ff`, no rebase. Not pushed, no PR opened in this step.

## 1. D-10: consent not carried to the provider (open in this PR, closed by the next PR)

When a buyer gives consent, there is no overlay, and the selected rail cannot carry consent (no overlay payload and no consent metadata on its checkout link), the checkout still proceeds. The sale then records `buyer_email_consent` as NULL.

- Current location: `web/app/api/billing/checkout/route.ts:441-445`. The line number moved from 418-424 because the merge added lines above it.
- Behaviour in this PR: reported to Sentry at error level with tag `consent_not_carried`, then the checkout continues.
- Closed by the next stacked PR, `feat/paddle-consent-receipt` at `d4da7e2d`: "fix(checkout): consent that cannot reach the provider is refused, before any receipt is written (ADR 0073 D7)". That commit changes `web/app/api/billing/checkout/route.ts` and `payments/src/settings_registry.ts`.
- This PR does not duplicate that fix. Reviewers should treat the NULL-consent path here as known and temporary.

## 2. The 13 tests part one skips, now running

Part one (`20c78c3b`) marks 13 checkout tests with `it.skip`:

- 11 in `web/app/api/billing/checkout/__tests__/route.test.ts`
- 2 in `web/app/api/billing/checkout/__tests__/billing_consent_checkout.pairwise.test.ts`

In this PR all 13 are plain `it(...)` tests. Part two had already un-skipped them before the merge (`79de817e` has no `it.skip` in either file), and the merge kept that side. They run in the full gate at the final head, and the counts are in the gate evidence.

The three skips left in the tree are not part of the 13. They are environment-gated: `payments/test/redis.test.ts` (live Upstash, `RUN_INTEGRATION`), `web/src/lib/__tests__/handle_pairwise.test.ts` (PICT present), and `web/e2e/b2c-confinement.spec.ts` (`PAY_HOST_LIVE`).

## 3. Duplicate route commit (same content, two SHAs)

Both commits are in this branch's history with the subject "fix(checkout): a 503 for a product with no usable rail is reported, with its own tag":

- `237311c2`
- `53384fdc`

Their file blobs are identical for all three files they touch:

| File | Blob at both commits |
|---|---|
| `web/app/api/billing/checkout/route.ts` | `ca09fc06` |
| `web/app/api/billing/checkout/__tests__/rail_pinned_to_label.test.ts` | `950c78cb` |
| `web/app/api/billing/checkout/__tests__/sentry_tags_transient_reads.test.ts` | `c88d7ac6` |

The two commits differ in patch-id only because their parents differ. The duplicate is harmless to the content. The merge policy (squash merge, no rebase, no force push) collapses it on merge. Nothing is rewritten.

## 4. Deploy precondition

Full detail is in `docs/handover/PR2_DEPLOY_PRECONDITIONS.md`. Before this merges:

`EXPAN_SETTINGS_PROVIDERS` (Production and Preview) and `data/settings/providers.json` must carry `payments.whop.enabled=true`, or Whop checkout is OFF.

A missing `providers.json` turns every provider OFF in every environment. The local file has no Whop entry, so Whop resolves to OFF there. Production and Preview each need the Whop entry set to `true`.

## 5. Test settings are pinned (ADR 0077 D-11)

The vitest setup (`tests/setup/providers.setup.ts`) pins both `providers.json` and `global.json` to committed fixtures in `tests/fixtures/`. No suite reads either file from `data/settings`. One exception to note: `payments/src/terms.ts` reads `terms.json` from disk, but the only suites that load it mock it.
