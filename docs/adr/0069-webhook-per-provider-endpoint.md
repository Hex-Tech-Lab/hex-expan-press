# 0069 — Webhook identity from the provider's own endpoint and secret

**Status:** Accepted (2026-12-09, founder decision in session; sandbox rails only)
**Amends:** ADR 0062, item 4 (routing). Item 6 (switched-off recording) is unchanged.

## Context

Two Standard Webhooks providers send the same headers (`webhook-id`, `webhook-timestamp`, `webhook-signature`). Both claimed `refund.created` from header presence and event type alone. The routing loop in `src/use_cases/billing/process_billing_webhook.ts` gave the delivery to the first adapter that claimed it, in list order. A validly signed delivery could therefore reach a verifier that did not sign it.

Reproduction: `708a6ffd` (red), replaced by `web/app/api/billing/webhook/__tests__/endpoint_identity.test.ts`.

Three further findings, all on the PR-1 tip:

1. The Whop verifier was not registered in `VERIFIER_FACTORIES` (`web/app/api/billing/webhook/verifiers.ts`). No Whop delivery could reach the Whop adapter.
2. The registry already declares a per-provider `route` for each rail (for example `/api/billing/webhook/whop`). No code read it.
3. A worktree's gitignored `data/settings/providers.json` that omits a rail made that rail's tests fail with 500 "provider not configured". Those tests now pin the inline defaults.

## Options

| | A. Shared endpoint, tighter claims | B. One endpoint and secret per provider (chosen) | C. Shared endpoint, provider token in the URL or a custom header |
|---|---|---|---|
| Industry norm | Not used by major webhook senders | Stripe, GitHub, Shopify and Standard Webhooks: one URL and one signing secret per integration | Rare. Query tokens end up in access logs |
| How identity is set | First claim in list order, then a secret check | The URL the provider was configured with, then that provider's secret | A token the provider must send on each delivery |
| Why yes | No change to dashboards | Two independent guards: the URL picks one verifier, and only that secret verifies. Each new provider adds one endpoint and cannot change another's routing | One URL |
| Why no | Any two providers with the same scheme and overlapping event names collide again; every new rail needs a claim audit | Each sandbox dashboard URL must be repointed once; the old root URL stops working | Tokens leak into logs; not every sender supports custom headers |
| Current state | In use; reproduced as wrong-provider routing | Not in use | Not in use |

**Recommendation: B.**

## Decision

1. Each provider has one endpoint, `/api/billing/webhook/{route}`, where `route` is the registry `route` token. The route is `web/app/api/billing/webhook/[route]/route.ts`.
2. The endpoint offers the request only to its own provider's verifier, found by `webhookEndpoint(route)`. No other verifier sees it.
3. The provider's own secret (`secret_env` in the registry) must verify the delivery. A delivery signed with another provider's secret is answered 401 Unauthorized and writes no row.
4. An unknown route is answered 404 Not Found before any body is read or any audit row is written.
5. The launch switch (ADR 0062) is unchanged. A switched-off endpoint verifies and records a delivery for manual review (`WEBHOOK_PROVIDER_SWITCHED_OFF`), and never processes a sale.
6. The claim (`canHandleWebhook`) is now a shape check on the endpoint's own adapter. It no longer chooses a provider.
7. The Whop verifier is registered in `VERIFIER_FACTORIES`.
8. The root `web/app/api/billing/webhook/route.ts` is removed.

## Consequences

- Each sandbox provider's dashboard webhook URL must point at its own route. For Whop this is `WHOP_SANDBOX_WEBHOOK_URL` = `https://{host}/api/billing/webhook/whop`. The founder approves that configuration change. After it is made, send a test event (recipe `webhook-test-event-on-create.md`).
- The verifier list helpers `routableVerifiers()` and `switchedOffVerifiers()` are removed. ADR 0062 item 4 is amended to match.
- Tests that depend on a provider's registry entry pin the inline defaults, so a local `providers.json` cannot change their result.

## Evidence

Commands run on branch `fix/webhook-per-provider-endpoint`, working tree after the change:

- `pnpm exec vitest run web/app/api/billing/webhook src/adapters/payments src/use_cases/billing payments`: 95 files passed, 1249 tests passed, 1 skipped (1250). Includes `endpoint_identity.test.ts` (6 tests).
- `pnpm exec vitest run src/adapters/payments/__tests__/whop.adapter.test.ts`: 56 of 56 passed with the inline defaults pinned (54 failed before the pin, against the local `providers.json`).
- `pnpm exec tsc --noEmit` at the repo root: exit 0. `pnpm exec tsc --noEmit` in `web/`: exit 0.
- Not fixed here, pre-existing on this tip and not in this change: `billing_consent_checkout.pairwise.test.ts` (3 failures) and `web/app/api/billing/checkout/__tests__/route.test.ts` (11 failures). Both depend on checkout settings, not on webhook routing, and are tracked in the hermetic fixture branch.
