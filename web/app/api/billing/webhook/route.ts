import * as Sentry from "@sentry/nextjs";
import type { NextRequest } from "next/server";
import { NextResponse } from "next/server";
import { createWebhookHandler, retryAfterHeaders } from "./handler";
import { routableVerifiers, switchedOffVerifiers } from "./verifiers";

export const runtime = "nodejs";

const handle = createWebhookHandler(() => routableVerifiers(), () => switchedOffVerifiers());

/** The shared route never verifies Polar. A Standard Webhooks delivery (webhook-signature header) that arrives here is a Polar
 *  delivery sent to the old endpoint. It is answered 503 Service Unavailable with Retry-After, not 400: a 400 is final for
 *  Polar and would lose a paid sale, while a 503 keeps Polar redelivering until the endpoint is repointed. It is logged and
 *  sent to Sentry. Any other traffic goes through the normal handler unchanged. */
export function POST(request: NextRequest) {
  if (request.headers.get("webhook-signature") !== null) {
    const message = "Polar delivery reached the shared webhook route; Polar is verified only on /api/billing/webhook/polar/sandbox and /polar/production. Update the Polar endpoint.";
    console.error(`[billing-webhook] ${message}`);
    Sentry.captureMessage(message, { level: "error", tags: { surface: "billing_webhook", reason: "polar_on_shared_route" } });
    return NextResponse.json(
      { ok: false, error: "Temporarily unavailable — retry" },
      { status: 503, headers: retryAfterHeaders() },
    );
  }
  return handle(request);
}
