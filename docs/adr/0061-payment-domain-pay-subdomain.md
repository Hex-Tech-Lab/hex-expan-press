# 0061 — Dedicated Payment Domain: pay.expanpress.com as the Sole Provider-Agnostic Checkout Origin

**Status:** Accepted (2026-10-15, founder decisions incl. URL form in Decision 4)
**Date:** 2026-10-15
**Supersedes (in part):** the "NO subdomains" rule in archived ADR 0030 (`docs/_archive/legacy_adrs/0030-domain-architecture-subpaths.md`) and locked decision 5 of the 2026-09-14 handover (`data/intel/THOS_2026-09-14_payment_rails.md` §2). Those rules still stand for creator pages: per-creator subdomains remain forbidden. This ADR adds one checkout hostname, `pay.expanpress.com`, because provider reviews work at hostname level and one fixed hostname is reviewed once for every provider. The earlier practice of linking Buy buttons to `/api/billing/checkout` on the main site is also replaced.
**Superseded-by:** —
**Amended:** 2026-12-13 (sandbox and KYC checkout domain, below)

## Context

Payment providers review the URL they approve. Paddle (and any other rail) asks for a checkout domain and a pricing URL. Until now, Buy buttons lived on `expanpress.com` under `/c/{handle}/{product}`, and provider submissions would have named the marketing domain. Changing providers would then mean changing the domain each provider approved, and the marketing site would load whatever provider code the checkout needs. A single checkout origin keeps the provider-facing surface fixed while rails change behind it. The founder decided this on 2026-10-15 and asked that it be recorded as an ADR; the decision record is the founder's statement in that session.

## Decision

1. **`pay.expanpress.com` is the only checkout origin.** It is the one domain submitted to every payment provider that reviews URLs. Submitting `expanpress.com` as the checkout domain is forbidden. Provider submissions wait until `pay.expanpress.com` is live.
2. **Provider SDKs and provider checkout code run only on `pay.expanpress.com`.** No provider SDK may be imported or loaded by a page served from `expanpress.com`. Verified by a code inventory and by the red-team audit of 2026-10-15.
3. **Route shape on `pay.expanpress.com`:** `/checkout/{product-uuid}` renders product, price, merchant-of-record line, a Buy button and a footer with Terms, Privacy, Refund Policy and the support email. It is a real page, not a redirect, because reviewers check the domain they approve. The Buy button calls the checkout route, which enforces consent and picks the rail. `proxy.ts` answers a bare 404 for every other `pay.` path, with no redirect to `expanpress.com`, except the legal pages, the checkout API and build assets. `expanpress.com` sends `/checkout/*` and `/api/billing/checkout` to `pay.` with a 307.
4. **URL form (decided 2026-10-15).** Sales pages are `expanpress.com/books/{creator}/{product}`, where `{product}` is `products.slug` (ADR 0065). Creator shelves are `/books/{creator}`. There is no `/authors` route. `/creators/` is not used because it collides with the creator portal at `/creator/signin`. `products.slug` is unique only per creator (`UNIQUE (creator_id, slug)`), so the creator stays in the path. The former stored derived copy of this path was dropped by `20261115100000`.
5. **Legacy redirects.** `/c/{creator}` returns 301 to `/books/{creator}`, and `/c/{creator}/{product}` returns 301 to `/books/{creator}/{product}`. They are configured in `web/next.config.ts`. Redirects stay in place so existing links keep working.
6. **robots.** `expanpress.com`: published `/books/*` may be indexed; drafts and unpublished titles get `noindex` (`storefrontRobots`). `/c/*` no longer carries a blanket `X-Robots-Tag` header. `pay.expanpress.com`: `Disallow: /` for all crawlers (`public/robots-pay.txt`, served by the proxy). Its legal pages stay reachable by humans through the footer.
7. **Legal pages are served on both domains.** Terms, Privacy, Refund Policy and the providers page must return 200 on `expanpress.com` and `pay.expanpress.com`.

## Consequences / Tradeoffs

- Provider changes no longer require a new domain submission. The cost is one extra hop for buyers, and the checkout page must look trustworthy on its own because it is a separate origin.
- Any Buy link on `expanpress.com` must point to `pay.expanpress.com/checkout/{id}`. A Buy button that still points to `/api/billing/checkout` on the main site bypasses this ADR and is a finding.
- Standing rule: a new provider SDK is added only to the `pay.` build surface, and a PR that imports one elsewhere fails review.
- Known gap: providers currently in use are hosted-redirect checkouts, so no overlay SDK is loaded yet. "Loads the active provider overlay" from the founder's note is therefore not implemented in PR 2a. It is recorded here so the first overlay provider is held to Decision 2.
- Failure mode to watch: the `pay.` host must not be able to start a charge for a product whose consent gate is closed. The consent check stays on the server route (see ADR 0060), not on the page.

## Amendment 2026-12-13: sandbox and KYC checkout domain

**Decision record:** the founder ruled on 2026-12-13 that sandbox and KYC work always lands in the test database, never in production. The founder delegated the domain choice to the coordinating Claude session the same day, which chose this option.

1. **`pay.expanpress.com` stays the only LIVE checkout origin.** Live sales, and every live provider submission, use it alone (Decision 1 is unchanged for live).
2. **`pay-test.expanpress.com` is the sandbox and KYC checkout origin.** It is served by its own Vercel project (`hex-pay-sandbox`) and always reads and writes the test database (`hex-expan-test`). A provider's sandbox or KYC review, including the Whop KYC sample sale, is pointed at `pay-test.expanpress.com`.
3. **The two never share a database.** Production and Preview deployments of `hex-expan-press` use the production database and cannot book sandbox sales: sandbox checkout is off there and the sandbox database guard (I1) names no production database. On `pay-test`, the guard names the test database and live booking is off. That last control is configuration, not code: the webhook's booking rule checks a live sale against S3 only, not against the database or the host. So `hex-pay-sandbox` keeps S3 unset or `false` and holds no live provider webhook secret and no live provider environment (for example `PADDLE_ENVIRONMENT=production`). Its checkout route also refuses a live product, a live provider and a live checkout URL on `pay-test` (PR #174).
4. **Same host rules as `pay.`.** `pay-test.expanpress.com` gets the pay-host boundary of Decision 3 and the `Disallow: /` robots rule of Decision 6. `proxy.ts` and the legacy redirects learn the host in PR #173.
5. **Sandbox gates.** *[Superseded by ADR-0078.]* Mode follows the provider credential (ADR-0078 Decision 1). Sandbox booking requires S2 enabled and I1 matching the registered test database ref. `VERCEL_ENV` does not select the mode or refuse sandbox bookings. See Decision 6 for the per-deployment S2 and I1 settings.
6. **How sandbox checkout is switched on, and where it must stay off.** Mode follows the provider credential and endpoint, as decided in ADR-0078. A sandbox sale is booked only when both S2 and I1 hold on the deployment (`bookingAllowed("sandbox", …)` in `payments/src/settings_registry.ts`, PR #171):
   - **S2, sandbox switch:** env `PAYMENTS_SANDBOX_CHECKOUT_ENABLED=true`, or registry `payments.sandbox_checkout_enabled: true`. The env value wins when set.
   - **I1, sandbox database guard:** env `PAYMENTS_SANDBOX_DATABASE_REF`, or registry `payments.sandbox_database_ref`, names the registered test project ref and must match the ref in `SUPABASE_URL` exactly (`https://<ref>.supabase.co`, no port, no user info). On `pay-test` that is the `hex-expan-test` ref. The check fails closed on a mismatch.

   **Safe scope.** S2 and I1 are set on the `hex-pay-sandbox` project only. On every `hex-expan-press` deployment (Production and Preview, both on the production database) S2 is unset or `false` and I1 is unset, so sandbox booking stays off. Live booking (S3, `PAYMENTS_LIVE_BOOKING_ENABLED` or `payments.live_booking_enabled`) is unset or `false` on `hex-pay-sandbox`.
7. **The pay-test host takes sandbox checkouts only.** The checkout handler refuses with 403 on `pay-test.expanpress.com` any product whose `checkout_mode` is not `sandbox`, and any rail whose provider mode is not `sandbox` (PR #174). A live URL on a sandbox product is already refused by `checkoutUrlProblem`.

### Acceptance gate before pay-test takes KYC or sandbox traffic

Nobody points a provider's sandbox or KYC review at `pay-test.expanpress.com` until every check below passes and is ticked here with the date and who checked it. Owner: the founder, unless named otherwise.

Order: checks 1 to 6 first. Then attach the domain to `hex-pay-sandbox` and point DNS at it, which checks 7 to 10 need; the hostname is not given to any provider or KYC reviewer while those run. Only when all ten pass does provider traffic start.

| # | Check | How it is verified |
|---|-------|--------------------|
| 1 | PR #173 (host confinement, trailing-dot and trailing-slash rules) is merged and deployed to `hex-pay-sandbox`. | PR state; deployment commit. |
| 2 | PR #171 and then PR #174 (sandbox-only gate) are merged and deployed to `hex-pay-sandbox`. | PR state; deployment commit. |
| 3 | *(Superseded by ADR-0078. Still required until the ADR-0078 code change removing the `bookingAllowed` and Paddle production refusals is deployed; then retired.)* `hex-pay-sandbox` serves a non-production `VERCEL_ENV` (custom environment or branch domain). | Vercel project settings. |
| 4 | On `hex-pay-sandbox`: `SUPABASE_URL` is the `hex-expan-test` project, `PAYMENTS_SANDBOX_DATABASE_REF` names the same ref, `PAYMENTS_SANDBOX_CHECKOUT_ENABLED=true`, live booking unset or `false`, no live provider webhook secret, and no live provider environment (for example no `PADDLE_ENVIRONMENT=production`). | Vercel env list (names and targets, no values pasted). |
| 5 | *(Amended by ADR-0078: production and preview hold no sandbox provider credentials and no sandbox database ref.)* On `hex-expan-press` Production and Preview, `PAYMENTS_SANDBOX_CHECKOUT_ENABLED` and `PAYMENTS_SANDBOX_DATABASE_REF` are unset, and the effective settings (not only the disk file) have `payments.sandbox_checkout_enabled` off and `payments.sandbox_database_ref` empty. Confirm `EXPAN_SETTINGS_GLOBAL` is unset (it can supply the whole global settings JSON), or read the effective global settings including that value. Also check the names `<PROVIDER>_SANDBOX_*`. Paddle reads `PADDLE_WEBHOOK_SECRET` for both modes, so verify that secret's mode on Production and Preview too; the name alone cannot separate sandbox from live. Until a mode-specific secret name is deployed, the "no sandbox provider credentials" claim holds only after that check. Preserve the production-ref refusal and the I1 match. | Vercel env list (names and targets, no values pasted); the effective settings source; the Paddle secret's mode, checked by the owner. |
| 6 | The sandbox provider's registry mode is `sandbox` and its rail URL is a sandbox URL. | Registry file on the test deployment; `checkoutUrlProblem` passes. |
| 7 | DNS resolves `pay-test.expanpress.com` to `hex-pay-sandbox` and TLS is valid. | `curl -I https://pay-test.expanpress.com/`. |
| 8 | `https://pay-test.expanpress.com/robots.txt` returns `Disallow: /`; `/c/x`, `/c/x/` and `/d/x` return 404 with no `Location`. | `curl -s` for the robots.txt body; `curl -sI` for each redirect path. |
| 9 | A live product on `pay-test` returns 403 with JSON `code` `live_product_on_sandbox_origin` (another 403, such as the country or consent gate, does not pass); a sandbox product returns 302 to the provider's sandbox host. | GET, not HEAD, since HEAD drops the body: `curl -s -w ' %{http_code} %{redirect_url}' "https://pay-test.expanpress.com/api/billing/checkout?product=<id>"`. |
| 10 | One sandbox sale end to end writes its order row to `hex-expan-test`, and none to production `public.orders`. | Row count in both databases before and after. |

**Gate result, 2026-12-23 (Cairo): all ten checks closed.**

| # | Result | Checked by |
|---|--------|------------|
| 1, 2 | Pass. PRs #173, #171 and #174 are merged and deployed to `hex-pay-sandbox`. | cloud session |
| 3 | Retired by ADR-0078. | cloud session |
| 4 | Pass, by variable names and targets. | cloud session, local session |
| 5 | Pass. The two `WHOP_SANDBOX_*` names were removed from Production and Preview after the founder's yes. | local session |
| 6, 7, 8, 9 | Pass. | cloud session |
| 10 | Pass. One sandbox sale at 12:55:41 is in `hex-expan-test`; production `public.orders` held 0 rows at 14:17:34. | local session |

**Consequences.** A provider sees two hostnames: `pay-test` for sandbox review and `pay` for live approval. The industry norm (separate sandbox and live endpoints on separate data, for example a provider's own sandbox API host) is followed. The cost is one more host to keep in step with `pay.` (legal pages, footer, robots).

## Amendment 2026-12-23: seller wording per provider

Decision 3 asks for a merchant-of-record line. Whop's Seller Terms (14 July 2026) call Whop merchant of record "for the purpose of card network rules and payment settlement only" and forbid presenting it as the seller.

1. For Whop orders the checkout line reads "Sold by ExpanPress. Whop processes your payment." Other providers keep the merchant-of-record line.
2. Buyer pages name ExpanPress only, with no personal name or address (founder, 2026-11-13, restated 2026-12-23).
3. Refunds: in full within 14 days, for any reason. The founder set 14 days; "any reason" was chosen by the 13-lens council.
4. Governing law of the buyer Terms: Wyoming, United States, without removing mandatory consumer rights where the buyer lives.
5. No country restriction. The buyer-country check stays off (founder, 2026-12-23).
6. The 14-day refund is offered on every order, subject to the rules of the payment provider. A seller of record, such as Paddle, has the final say on its own orders; ExpanPress approves refunds when it is the seller.
7. Tax: the Whop account is set to "Whop collects and remits", added on top of the price (read by the founder on 23 December 2026).

8. Nothing is hard-coded (founder, 2026-12-23). The seller name (`storefront.seller_name`), refund days (`delivery.refund_window_days`) and link days (`delivery.link_ttl_days`) are settings. `scripts/sync_legal_settings.ts` writes them into the legal pages at each web build. Who sells on a rail is the provider's `seller_role`.
9. The format shown to the buyer comes from the release file: PDF, EPUB, audiobook or bundle (`storefront.format_labels`).
10. A full refund ends the download link and blocks any later one for that sale (`payments/src/link_revocation.ts`, `payments/src/refund_mark.ts`).

**Open items for EU and UK buyers:** trader name and address disclosure, the online withdrawal function, and legal review of these pages. They do not block KYC and do not restrict where we sell (decision 5). They are legal duties to close early, and the owner accepted selling before they are closed by keeping the country check off.

## Sources

- Founder decision record, session of 2026-10-15 (pasted from the Claude web planning thread): domain, route shape, `/books` and `/authors` naming, robots rules, Paddle form values.
- `web/src/components/storefront/storefront.tsx` (`productSlugOf`, `fetchStoreProduct`): current product lookup by creator handle plus slug.
- Live `hex-expan-press` schema, read-only, 2026-10-15: `products` unique constraints (2026-10-15 snapshot; the two derived-identifier keys were dropped 2026-11-16 by `20261115100000`, and `(creator_id, slug)` is unchanged); three product rows with two distinct slugs.
- ADR 0060 (universal consent enforcement at the checkout route).
