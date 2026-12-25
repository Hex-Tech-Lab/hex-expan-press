# Payment routing, phase 1 (spec, revision 2)

Status: draft for founder review. Scope: B2C payment checkout only. Recorded 2026-12-10 (Cairo).
Revision 2 replaces revision 1. Revision 1 proposed a second router and three modes. That was wrong: `MatrixRouter` already is the router. This revision removes the duplicate.

## 1. Phase 1 limits (the contract)

- At most two providers in phase 1: `whop` (primary) and `paddle` (second).
- Paddle takes no live sales until its KYC passes. Whop takes live sales only after its KYC passes.
- A fallback (`paddle` behind `whop`) is enabled only after both KYCs pass. Until then the fallback route is absent.
- Checkout offers the router only the routed rails (`routedRails`) that can book the sale here (`railProblem` in `web/app/api/billing/checkout/bookable-rail.ts`: origin, provider verified for live sales, credentials). A rail left out is reported, and another routed provider, the fallback included, takes the sale. The checkout page uses the same rule, so it shows the provider that is charged.
- A launch with one provider live is valid. That provider is the only route.
- No other provider appears in routing config, code defaults or tests. Other providers stay as explicit `enabled: false` entries in the catalogue, and nothing routes to them.

## 2. The router: `MatrixRouter` (no new router)

`src/infrastructure/matrix_router/matrix_router.ts` already does what the buyer flow needs. It is the single decision point for "which provider gets this turn".

- Distribution: a Redis counter (`INCR`) gives each incoming request the next position. Positions map onto the routes by weight. Over time each provider receives turns in proportion to its weight.
- Cascade: a route with weight `0` is used only when every route with a positive weight is marked down. This is the failover tier.
- Health: `markProviderDown(namespace, id, provider, durationMs)` takes a provider out of rotation for a window. When the window passes, the provider returns to rotation automatically.
- If every route is down, the router throws `MatrixRouterUnavailableError`, and checkout answers 503.

So the 2D behaviour (distribute and cascade at once) is already the router's design. Phase 1 uses it with one positive route and no weight-0 route.

`payments/src/provider_router.ts` is a second, unused wrapper around the same router. Decision: delete it. Two routers for one decision is the defect the founder identified. The industry pattern for this is a single upstream balancer with priority tiers (failover) and weights (distribution), such as Envoy's priority levels and weighted clusters. `MatrixRouter` already has both.

Options considered:

- A. Use `MatrixRouter` as the only router, fed by config. Recommended. Pro: already tested (`matrix_router.test.ts`), already concurrency-safe. Con: the weight-0 cascade has no test yet, and must get one.
- B. A new `selectRail` router, as in revision 1. Rejected: a duplicate decision point.
- C. An external load balancer. Rejected for phase 1: a new paid service and a new failure point for two providers.

## 3. Checkout is a pipeline

Checkout does not decide the provider. Its steps, in order:

1. Load the product's active rails from the database (each row has a `checkout_url`).
2. Build candidate routes: the rails whose provider is in the routing config, with the config's weight.
3. Ask `MatrixRouter` for the provider for this request.
4. Redirect to the rail for that provider.

Checkout holds no weights, no order and no provider names. All of that is in the routing config.

## 4. Where the values live

- Source of truth: a typed TypeScript module in a tracked directory, `payments/config/routing.ts`. It is not gitignored, and it is part of the build, so every deploy has it. No runtime file read, no second copy.
- It holds the provider switches, the routing weights and the breaker window. Each provider in the catalogue has an explicit `enabled: true` or `enabled: false`. No default exists anywhere.
- A missing or invalid value is a build failure (the type checker) or, if it reaches runtime, a named configuration error reported to Sentry, with checkout answering 503.

The current `data/settings/*.json` files are a separate problem. `data/` is gitignored, so a Git-based deploy does not contain them, and the registry falls back to inline values. The founder's point stands: settings must sit in a tracked, deployed location. Moving the other registry files out of `data/` is a separate item (section 9), not part of this change. Not yet verified in production logs.

## 5. Health signal

- A provider leaves rotation only through `markProviderDown`. Nothing else writes the breaker.
- A health check (a scheduled probe of each provider's status) calls `markProviderDown` when a provider is unhealthy. When a provider is healthy again, the probe clears its down state so it re-enters rotation. Each transition is logged and reported to Sentry, and recorded so the state is auditable.
- Phase 1 has no fallback, so the probe is not required to launch with one provider. It is required before a fallback route is added. It is scheduled work, not built in this change.

## 6. E-sign is separate

- E-sign (B2B onboarding documents) has its own config block, read only by the e-sign code.
- The portal settings port returns e-sign and payment data as separate objects. Payment code never reads e-sign values, and e-sign code never reads payment values.
- The hard-coded e-sign values in `src/adapters/settings/env_settings.adapter.ts` (`mode: '2d'`, the `'firma'` default, `ESIGN_FALLBACKS` parsing) move into the e-sign block with explicit values.

## 7. Hard-coding removed by this change

- `lemonsqueezy` and `fastspring` fallback defaults in the payment routing defaults.
- The `2d` mode name in the payment routing defaults and in the e-sign adapter. The concept stays; it is the router's behaviour, not a mode setting.
- The 15-minute breaker window: `DEFAULT_DOWN_MS` in `matrix_router.ts` and the literal in `provider_router.ts`. Both move to the routing config.
- The `paddle` weight `100` default.

## 8. Completion check

- A test that a weight-0 route is used only when all positive routes are down (cascade). Added to `matrix_router.test.ts`.
- A test that distribution by weight holds under concurrency (the existing test, kept).
- Config tests: a missing or invalid `enabled` fails with a named error; the routing config has an explicit switch for every catalogue entry.
- Checkout route test: the route does not import `MatrixRouter` directly; it passes config-derived routes and redirects to the returned rail.
- `provider_router.ts` deleted, and no import of it remains.
- PICT model updated for the routing factors; rows regenerated with `/usr/local/bin/pict`.
- The existing 13 failing checkout tests remain the only failures (pre-existing, not introduced here).

## 9. Scheduled (not in this change)

- Move the remaining registry files out of gitignored `data/` into tracked, deployed config, and confirm in production logs which values currently fall back to inline defaults.
- Health probe job, required before any fallback route is added.
- E-sign block (section 6), if it is not in this change.

## 10. Revision 3 status (2026-12-10, Cairo)

Done on branch `refactor/b2b-b2c-separation`:

- The payment routing block is removed from the global registry, with its hard-coded `lemonsqueezy`/`fastspring` fallbacks and `2d` mode (section 7).
- `payments/src/provider_router.ts` and its test are deleted. `MatrixRouter` is the only router.
- The portal settings port serves B2B (e-sign) only. Payment fields were removed from `PortalSettings`.
- E-sign values live in `src/config/esign.ts` (tracked, B2B only). The adapter reads them, and env vars still override at deploy time. The `2d` mode is gone from e-sign.
- The e-sign webhook times its audit insert from `ESIGN_CONFIG.terminal_reject_audit_timeout_ms` (3500 ms, so that the answer arrives within the 5 seconds Firma waits), not from the payment webhook budget.
- The weight-0 cascade rule has tests in `matrix_router.test.ts` (primary healthy, primary down, recovery, both down, no fallback).

Not done yet (next work, in order):

1. Whop-only single mode in checkout. Checkout still ranks DB rails with `MatrixRouter` (weights from the database). Phase 1 needs the routes to come from the config: primary `whop` at weight 100, fallback absent. The payments test world (paddle-based rails and the PICT `provider` factor) must be reworked for `whop` first, then for `paddle` with the same single-mode tests, then the 2D work.
2. Move `payments/config/routing.ts` in as the single source of the provider switches and the routing config, with explicit `enabled` for every provider (section 4).
3. Health probe: required only before a fallback is enabled. Per the founder, it is built after KYC.

## 11. B2B / B2C audit (2026-12-10)

Tenet: B2B (e-sign, creator onboarding) and B2C (buyer checkout, payments) stay separate. See the memory `b2b-b2c-separation`.

| Finding | Where | Status |
|---|---|---|
| Portal settings returned payment routing to e-sign paths | `src/adapters/settings/env_settings.adapter.ts`, `src/domain/settings/settings.port.ts` | Fixed |
| E-sign webhook timed its audit insert with the B2C webhook budget | `web/app/api/esign/webhook/route.ts` | Fixed |
| E-sign values hard-coded in the adapter (`'2d'`, `'firma'`) | `env_settings.adapter.ts` | Fixed (moved to `src/config/esign.ts`) |
| Second router duplicating `MatrixRouter` | `payments/src/provider_router.ts` | Fixed (deleted) |
| Creator consent texts and the consent evidence path live in the payments registry, and B2B code reads them | `payments/src/settings_registry.ts` (`consentTextVersion`, `CONSENT_EVIDENCE_SEGMENT_CONTRACT`), used by `src/use_cases/create_esign_envelope.ts`, `src/use_cases/process_esign_webhook.ts`, creator pages | Open: move to a B2B config. Scheduled. |
| Creator pages and the e-sign webhook read the shared registry for the support address, auth redirect hosts, and the Supabase admin client | `web/app/creator/*`, `web/app/api/esign/webhook/route.ts`, `payments/src/supabase_admin.ts` | Shared infrastructure, named here. Keep shared, do not add payment keys to them. |
| Checkout gates on creator consents C1 to C3 (B2B state decides whether a B2C sale is allowed) | `web/app/api/billing/checkout/route.ts` (`checkCreatorConsents`) | Intentional business rule. Confirm with the founder, and keep it named. |

No B2C module imports e-sign code. Checked with `rg` on `payments/src`, `src/adapters/payments`, `src/use_cases/billing`, `web/app/checkout`, `web/app/books`, `web/app/api/billing`, and `web/src/components/storefront`.

## 12. Revision 4 status (2026-12-10, Cairo): checkout reads the single-provider setting

The side-agent finding (checkout ranked database rows by weight, and no setting told it to use Whop only) is closed in the working tree:

- `payments/config/routing.ts` is one of two inputs to provider switches (the other is providers.json) and the phase 1 routing (single, primary `whop`, no fallback, KYC flags). Routing alone never switches a provider on. A provider is ON only when `providers.json` has an entry with `enabled` true and the config switches it on. An absent entry is OFF (reported as `entry_absent`). A disagreement in either direction is reported (`switch_disagrees`) and the provider is OFF. A missing `providers.json` turns every provider OFF in every environment: an error in production, a warning elsewhere (amended 2026-12-12).
- `payments/src/checkout_routes.ts` builds the routes checkout may offer: the primary at weight 100 when its rail exists, and a weight-0 fallback only when set and both KYCs have passed. Rails for other providers are ignored, so a Paddle row cannot take a buyer.
- Checkout validates the config on each request. A violation answers 503 `routing_config_invalid` and is reported to Sentry. A missing primary rail is refused as `no_routed_rail`.
- `payments/test/checkout_routes.test.ts`: 46 tests with `matrix_router` pass, covering the shipped config, explicit switches, the paddle-row exclusion, the fallback rule and the contract violations.

Not closed, and why the branch is not committed: 88 tests in 10 files still fail. They are built on paddle rails and the old provider precedence (86 in the checkout suites, 2 in `providers_loader.test.ts`). Those suites must move to Whop first, then to Paddle, as the founder set the order. Until they pass, no commit, no push, and no Paddle rail.

E-sign fixes from the altitude review (applied, tests green, `tsc` clean):

- The fallback loop never ran after a failed primary. The router now picks over all routes. A provider that failed in this request is excluded, so the cascade does not depend on Redis. The aggregate error keeps its `AggregateError` cause.
- The dead `mode` field is removed from the e-sign strategy type and adapter.
- An unregistered e-sign provider name fails when the adapter is built, not when a creator is sent a document.

Open items from the review, placed on the list: consent texts still in the payments registry (B2B reads them); the e-sign webhook route builds its own service-role client instead of `getSupabaseAdmin()`; the e-sign path reports router errors to the console only. The spec's section 4 is now true (the config module exists).

Health probe: after KYC, as the founder set. Required only before a fallback route.
