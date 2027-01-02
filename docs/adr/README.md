# Architecture Decision Records

The public decision log for ExpanPress in the Next.js App Router era (Wave 6 onward).
Each ADR records one decision: its context, the choice made, and its consequences.
New ADRs use [`TEMPLATE.md`](TEMPLATE.md) and take the next free number.

| ADR | Title |
|---|---|
| [0053](0053-nextjs-app-router-migration.md) | Next.js App Router migration |
| [0054](0054-ssr-pkce-auth-and-middleware-refresh.md) | SSR PKCE auth and middleware token-refresh boundary |
| [0055](0055-edge-node-runtime-boundary.md) | Edge / Node.js runtime boundary |
| [0056](0056-tactile-neo-minimalism-design-system.md) | Tactile Neo-Minimalism design system |
| [0057](0057-webhook-idempotency-and-fail-closed.md) | Webhook idempotency and fail-closed financial writes |
| [0058](0058-zero-trust-esign-evidence-pipeline.md) | Zero-trust e-sign evidence pipeline (DNS-pinned SSRF defense) |
| [0059](0059-idempotent-ssr-retries.md) | Idempotent-only skew retries in Supabase SSR clients |
| [0060](0060-universal-consent-enforcement.md) | Universal consent enforcement at edge and action boundaries |
| [0061](0061-payment-domain-pay-subdomain.md) | Dedicated payment domain: pay.expanpress.com, pay-test sandbox origin |
| [0062](0062-payment-rail-launch-switch.md) | Payment rail launch switch (rails stay defined, enabled by settings) |
| [0063](0063-r2-sync-freshness-contract.md) | R2 sync freshness and overwrite contract (source-ETag marker, conditional writes) |
| [0064](0064-remove-immutable-cover-cache.md) | Remove the immutable cover cache rule (reinstatement conditions recorded) |
| [0065](0065-identifier-rules.md) | One identifier rule for creator handles and product slugs |
| [0069](0069-webhook-per-provider-endpoint.md) | Webhook identity from the provider's own endpoint and secret |
| [0078](0078-sandbox-live-separation-by-credential.md) | Sandbox and live separation by provider credential and database |
| [0102](0102-vercel-deploys-only-main.md) | Vercel deploys only main; previews are made by hand |
| [0103](0103-refunds-of-one-sale-add-up.md) | Refunds of one sale add up, whenever they arrive |
| [0113](0113-one-shared-whop-consent-checkout.md) | One Whop consent checkout is shared by all buyers of a product |
| [0116](0116-review-machines-first-then-one-prompt.md) | Review: machines first, then one measured prompt |
| [0117](0117-daily-library-audit.md) | A daily audit of the libraries the shop runs with |
| [0118](0118-agreement-per-book.md) | Each book has its own agreement PDF, and the signed share is the booked share |
| [0119](0119-whop-checkout-carries-address-and-link.md) | Whop's checkout carries the buyer's address and the link source |
| [0120](0120-consent-c1-stands-on-answers.md) | Consent C1 stands on a full set of answers, and the database keeps it so |
| [0121](0121-signed-agreements-in-two-own-stores.md) | Signed agreements are kept in two stores of our own, and the creator downloads them from us |
| [0122](0122-evidence-only-from-its-source.md) | Evidence is written only by the one who can know it |
| [0123](0123-paid-sale-of-a-blocked-book.md) | A paid sale of a book that may not be sold is delivered and told to a person |
| [0124](0124-unsubscribe-by-hash.md) | Unsubscribe by the hash of the address; one source of addresses for news and offers |

## Held in the private register

One number series covers both registers. These records are kept privately; only the number and title appear here.

| ADR | Title |
|---|---|
| 0092 | Buyer data retention (amended 2026-12-23) |
| 0100 | House titles in the launch check |
| 0101 | How decisions are made and recorded |
