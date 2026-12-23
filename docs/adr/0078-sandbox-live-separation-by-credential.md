# 0078 — Sandbox and live separation by provider credential and database

**Status:** Accepted
**Date:** 2026-12-15 (decision approved by the founder in session; the date the decision was made)
**Supersedes:** ADR-0061 Decision 5 (VERCEL_ENV as the sandbox deployment class), ADR-0061 Decision 6 "Safe scope" (sandbox switches on `hex-pay-sandbox` only), and ADR-0077 D-18 (production sandbox switch with database ref).
**Superseded-by:** — (still standing)

## Context

Pre-launch, pre-KYC. We will need to test live functionality while live sales run, and to onboard new providers while existing providers take live payments. Before this ADR, the code refused any sandbox sale on a deployment whose `VERCEL_ENV` is `production` (`isProductionDeployment()`, `payments/src/settings_registry.ts`). That blocked sandbox testing alongside live, and it was the only control that did so. Database safety already rests on I1: sandbox books only when `SUPABASE_URL` is exactly the registered test ref. Providers issue a separate live and a separate sandbox credential and a separate webhook endpoint and secret for each; this is the industry norm (for example Stripe test and live keys).

## Decision

1. **Mode follows the provider credential (see Implementation status).** A sale is `live` when it arrives through live provider credentials and endpoints, and `sandbox` when it arrives through sandbox credentials and endpoints. `providerMode` on the sale event is the record of that choice. Nothing else selects the mode. Each webhook derives its mode from the credential or endpoint that authenticated it, never from payload flags, registry settings or `PADDLE_ENVIRONMENT`.
2. **Naming.** Credentials are named per provider and mode, for example `<PROVIDER>_LIVE_*` and `<PROVIDER>_SANDBOX_*`. The provider issues each key to us. We choose the names and the storage.
3. **Two databases, one each.** Production deployments use the production database. Sandbox traffic is handled only by the sandbox deployment (`hex-pay-sandbox`), which uses the test database (`hex-expan-test`). A deployment has exactly one `SUPABASE_URL`. No deployment reads both.
4. **The deployment guard is removed.** `isProductionDeployment()` stops being a refusal condition. It must not be used to decide the mode.
5. **Guards that replace it.** (a) Sandbox books only when I1 matches the test ref exactly (fail-closed, unchanged). (b) The guard rejects the known production ref by a constant in code, independent of the configured sandbox ref. A test sets both I1 and `SUPABASE_URL` to the production ref, enables S2, and asserts refusal for each `VERCEL_ENV` value: unset, `preview`, `development` and `production`. I1 alone passes when both values match, so this test fails if the constant guard is removed. (c) Production holds no sandbox provider credentials and no sandbox database ref; check 5 enforces this by variable name. (d) Each provider's sandbox webhook endpoint and secret are separate from live ones and point only at the sandbox deployment. Not yet true for Paddle: its registry `secret_env` is still `PADDLE_WEBHOOK_SECRET`, whose name carries no mode (ADR-0061 check 5), so every Paddle sale is refused until a mode-specific secret is deployed. (e) Sandbox provider credentials are scoped to the sandbox project and to trusted branches only. Preview deployments of untrusted or fork pull requests receive no sandbox credentials.

**Implementation status:** the `VERCEL_ENV` refusal is absent from `bookingAllowed` (`payments/src/settings_registry.ts`) and from the server and browser Paddle environment checks (`src/adapters/payments/paddle.adapter.ts`, `web/src/lib/paddle-env.ts`). `isProductionDeployment()` is no longer in the code. The production-ref guard is a constant comparison in `sandboxDatabaseMatches`. Webhook mode derivation from the credential (Decision 1) is implemented in `payments/src/credential_mode.ts` for Whop, Paddle, Creem, FastSpring and Fungies: the mode is the `LIVE` or `SANDBOX` part of the verifying secret's variable name (Decision 2), and a contradicting payload flag, `provider_mode` or `PADDLE_ENVIRONMENT` is refused. Only Whop has a mode-named secret today; the sales of the other four are refused until each has one. The Polar, Lemon Squeezy and Payhip parsers set no mode, so their sales are refused until that code is written. This ADR does not decide the release gate, which is still open.
6. **Sandbox switch S2 stays per deployment.** S2 (`PAYMENTS_SANDBOX_CHECKOUT_ENABLED`) and I1 are set on the sandbox deployment only. Production leaves both unset.
7. **Live switch S3 stays per deployment.** `PAYMENTS_LIVE_BOOKING_ENABLED` is set on production; it is off on the sandbox deployment.

## Workflow (one codebase, two deployments)

- **One codebase.** Both Vercel projects are connected to the same GitHub repository. A fix is made once, on a branch, and merged to `main`.
- **Production** builds from `main` and serves live traffic.
- **Sandbox** builds the same commit from `main` so the two stay in step, and points at the test database.
- **Review deployments.** Every branch or pull request gets a Vercel preview deployment automatically. Test a change there, against the test database, through the sandbox project. Stable per-branch URLs are provided by Vercel's git branch aliases; the exact alias behaviour on this account is to be verified before relying on it.
- **Promotion.** A tested deployment is promoted to production, or the merge to `main` builds production. Verify on this account whether promotion of an existing preview is available and seamless, before adopting it as the release path.
- **Release gate.** A change reaches production only after its sandbox run passes. A merge to `main` must not build production ahead of that result. **Not enforced today:** nothing blocks a `main` build or promotion on a pending or failed sandbox result, and a merge can build production before that result exists. The policy is accepted; the control is not. How it is enforced (branch protection, required check, or deployment gate, bound to the deployed commit SHA) is to be chosen and verified before the first release under this ADR.
- **Settings differ only in environment variables.** Code does not differ between the two projects.

## Consequences / Tradeoffs

- **Easier:** live and sandbox run side by side; a provider can be onboarded in sandbox while it takes live sales; the mode is visible on every sale.
- **Harder:** a bad merge reaches both projects. Release gating and a passing sandbox run before promotion become mandatory.
- **Accepted cost:** the deployment guard was a second, independent control. It is removed; the replacement is credential separation, I1, the test in 5(b), and check 5. Any change to those controls needs a new ADR.
- **Limits.** Supabase free tier allows 2 active projects per member; the two databases use both. Vercel Hobby allows one concurrent build; two projects building from `main` queue. Vercel project count is 200 on Hobby.
- **Failure modes to watch.** A sandbox credential set on production; a sandbox webhook URL pointed at production; `SUPABASE_URL` edited on the wrong project.

## Sources

- `docs/adr/0061-payment-domain-pay-subdomain.md` (Decisions 5 and 6; acceptance gate checks 3 and 5)
- `docs/adr/0077-base-stack-decisions-12-dec-2026.md` (D-18), held in the WSL checkout
- `payments/src/settings_registry.ts` (`isProductionDeployment`, `bookingAllowed`, `sandboxDatabaseMatches`)
- Founder decision in session, 2026-12-15, after the 13-advisor council run (inline)
