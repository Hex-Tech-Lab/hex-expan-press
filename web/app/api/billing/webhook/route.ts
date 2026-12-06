import * as Sentry from "@sentry/nextjs";
import { NextResponse } from "next/server";

export const runtime = "nodejs";

/**
 * Retired shared billing webhook endpoint (retired 2026-12-06). Providers are served by their own routes; at present the only
 * one is Whop's, /api/billing/webhook/whop. This endpoint processes nothing and writes nothing. It answers 410 Gone and sends a Sentry
 * event for every hit, so a provider still pointed here is visible instead of silently dropped.
 * The body is neither read nor stored (it can carry buyer data). Only the presence of a signature header is used, as a
 * coarse provider hint for the operator.
 * Delete this file once the Sentry event shows no hits for the agreed window.
 */
export function POST(request: Request) {
  const hint = request.headers.has("paddle-signature")
    ? "paddle"
    : request.headers.has("webhook-signature")
      ? "standard_webhooks"
      : "unknown";
  const err = new Error("Shared billing webhook endpoint is retired; delivery refused, not processed");
  console.error(`[billing-webhook] ${err.message} (provider hint: ${hint})`);
  Sentry.captureException(err, { tags: { surface: "billing_webhook", reason: "shared_route_retired", provider_hint: hint } });
  return NextResponse.json({ ok: false, error: "Gone" }, { status: 410 });
}
