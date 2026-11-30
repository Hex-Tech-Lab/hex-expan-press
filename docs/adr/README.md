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
| [0059](0059-idempotent-ssr-retries.md) | Idempotent-only skew retries in Supabase SSR clients |
| [0062](0062-payment-rail-launch-switch.md) | Payment rail launch switch (rails stay defined, enabled by settings) |
| [0063](0063-r2-sync-freshness-contract.md) | R2 sync freshness and overwrite contract (source-ETag marker, conditional writes) |
| [0064](0064-remove-immutable-cover-cache.md) | Remove the immutable cover cache rule (reinstatement conditions recorded) |
| [0066](0066-release-delivery-storage-cascade.md) | Release delivery storage cascade: R2, then Upstash Blob, then Supabase Storage (Upstash tier not yet built) |
| [0067](proposed/0067-per-sale-watermark-anchor.md) | Per-sale watermark anchor (index entry; full record in the private register) |
