import * as Sentry from "@sentry/nextjs";
import type { NextRequest } from "next/server";
import { createWebhookHandler } from "./handler";
import { routableVerifiers, switchedOffVerifiers } from "./verifiers";

export const runtime = "nodejs";

const handle = createWebhookHandler(() => routableVerifiers(), () => switchedOffVerifiers());

/** The shared route never verifies Polar. A Standard Webhooks delivery (webhook-signature header) that arrives here is a Polar
 *  delivery sent to the old endpoint. It is refused as before (400), but logged and sent to Sentry, so a misrouted Polar
 *  endpoint is visible instead of failing silently. */
export function POST(request: NextRequest) {
  if (request.headers.get("webhook-signature") !== null) {
    const message = "Polar delivery reached the shared webhook route; Polar is verified only on /api/billing/webhook/polar/sandbox and /polar/production. Update the Polar endpoint.";
    console.error(`[billing-webhook] ${message}`);
    Sentry.captureMessage(message, { level: "error", tags: { surface: "billing_webhook", reason: "polar_on_shared_route" } });
  }
  return handle(request);
}
