import { withSentryConfig } from "@sentry/nextjs/config";
import { join } from "node:path";
import type { NextConfig } from "next";

// The pay host (ADR 0061) and the sandbox and KYC checkout host (ADR 0061 amendment, 2026-12-13) come from the one module
// that proxy.ts also imports, so the redirects and the host gate cannot drift. The checkout origin gate imports it too once
// PR 174 lands.
import { PAY_HOST, PAY_TEST_HOST } from "./src/lib/pay-hosts";

// Legacy-URL preservation during the phased static->Next migration.
// Directory-style URLs (trailing slash, no filename) were rewritten to static
// HTML in public/. Exact-filename URLs (privacy.html, assets) are served by
// public/ directly and need no rewrite. Sprint 16: /c/<handle> and
// /c/<handle>/<product> are real SSR app routes now — the DIR_ROUTES
// rewrites and the frozen public/c/ HTML are deleted. Trailing-slash legacy
// URLs still get a one-hop 308 to the no-slash form, now from proxy.ts
// (skipTrailingSlashRedirect below).

// A redirect's host condition is matched by Next as an anchored regex against the Host header (port removed,
// lowercased). Escape the dots and allow the trailing-dot form, which is the same DNS name (#173 F-02).
const hostCondition = (host: string) => ({ type: "host" as const, value: `${host.replace(/\./g, "\\.")}\\.?` });

const nextConfig: NextConfig = {
  reactStrictMode: true,
  // trailingSlash stays FALSE: /api/* webhook endpoints are called with exact
  // no-slash URLs registered at external providers (Firma, Polar). With true,
  // those POSTs 308-redirect to a slash variant and webhook senders that do
  // not follow redirects break. Legacy page URLs with trailing slashes get a
  // one-hop 308 to the no-slash form, then the rewrite serves the same HTML.
  trailingSlash: false,
  // Next's own trailing-slash 308 runs before proxy.ts and cannot see the host, so it answered /c/x/ and /d/x/
  // on the pay hosts with a redirect instead of their hard 404 (#173 F-03). proxy.ts applies the same 308 on
  // every other host, and on a pay host only for a path it serves. Paths the proxy matcher excludes (/_next/static,
  // /_next/image, /favicon.ico) get no slash redirect at all; a slash-suffixed form of one of them answers 404, which no
  // browser or asset reference requests.
  skipTrailingSlashRedirect: true,
  typescript: { ignoreBuildErrors: false },
  // Sentry bundle trimming (Wave 8.2). @sentry/nextjs v11 applies its treeshake
  // flags via webpack DefinePlugin only, which Turbopack (Next 16's builder) never
  // runs — so the same compile-time constants are defined here, where both
  // bundlers honour them. Replay is not enabled (no replayIntegration in
  // sentry.client.config.ts); these drop its residual code paths and SDK debug logging.
  // These defines apply to client, server AND edge bundles — only flags that are safe
  // everywhere belong here.
  compiler: {
    define: {
      __SENTRY_DEBUG__: false,
      // NOT __SENTRY_TRACING__: compiler.define also reaches the Sentry code bundled into
      // server + edge chunks, so it would strip server/edge tracing too. Next 16 has no
      // client-only define under Turbopack (the webpack() hook never runs there).
      __RRWEB_EXCLUDE_IFRAME__: true,
      __RRWEB_EXCLUDE_SHADOW_DOM__: true,
      __SENTRY_EXCLUDE_REPLAY_WORKER__: true,
    },
  },
  // ADR 0061: creator storefronts moved from /c/ to /books/. Old links keep working through 301s.
  // Redirects run before proxy.ts, so each one excludes both pay hosts (missing host conditions; Next applies a
  // redirect only when no missing item matches). On pay and pay-test these paths must reach proxy.ts and return
  // its hard 404, not a 301.
  // Every other host (apex and www) keeps the legacy redirect.
  async redirects() {
    const notPayHost = [hostCondition(PAY_HOST), hostCondition(PAY_TEST_HOST)];
    return [
      { source: "/c/:handle", destination: "/books/:handle", statusCode: 301, missing: notPayHost },
      { source: "/c/:handle/:product", destination: "/books/:handle/:product", statusCode: 301, missing: notPayHost },
      // Buyer download route moved under /books (B2C confinement). Any /d/{token} link already sent keeps working.
      { source: "/d/:token", destination: "/books/d/:token", statusCode: 301, missing: notPayHost },
    ];
  },
  // Static assets only. The former immutable /covers rule was removed: no cover is
  // published at a fixed path, so an immutable one-year cache would serve stale covers.
  // See docs/adr/0064-remove-immutable-cover-cache.md before reinstating it.
  async headers() {
    return [
      {
        source: "/assets/:path*",
        headers: [
          {
            key: "Cache-Control",
            value: "public, max-age=86400, stale-while-revalidate=604800",
          },
        ],
      },
      {
        source: "/books/legal/providers.html",
        headers: [{ key: "X-Robots-Tag", value: "noindex, nofollow" }],
      },
      {
        source: "/legal/providers.html",
        headers: [{ key: "X-Robots-Tag", value: "noindex, nofollow" }],
      },
    ];
  },
  // Sprint 15: the webhook resolves products from Supabase (resolveProductByAlias)
  // — no runtime config.*.json enumeration, so the former outputFileTracingIncludes
  // bundling of payments/config.*.json + books/*.json is gone.
  // Storefront SSR resolves cover_image & preview_pdf from books/*.json via products.book_registry
  // (or settings_registry fallback), so bundle books/*.json with the /books/** server routes.
  outputFileTracingRoot: join(__dirname, ".."),
  outputFileTracingIncludes: {
    "/books/**": ["../books/*.json"],
  },
};

export default withSentryConfig(nextConfig, {
  org: process.env.SENTRY_ORG || "hex-org",
  project: process.env.SENTRY_PROJECT || "hex-expan-press",
  // Uploads are skipped silently when no token is present (local dev)
  authToken: process.env.SENTRY_AUTH_TOKEN,
  silent: true,
  // Without this, Sentry 11.29 adds a public /sentry-tunnel route to every build on Vercel. Our browsers report to Sentry directly.
  tunnelRoute: false,
  // v11 removed the top-level disableLogger (it was silently ignored); this is its
  // replacement for webpack builds — compiler.define above covers Turbopack.
  webpack: { treeshake: { removeDebugLogging: true } },
});
