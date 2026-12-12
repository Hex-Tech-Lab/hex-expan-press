import { NextResponse, type NextRequest } from "next/server";
import { createWebhookHandler } from "../handler";
import { webhookEndpoint } from "../verifiers";
import { reportPaymentFault } from "../../../../../../payments/src/fault_reporter";

export const runtime = "nodejs";

// Fault reporter area for a delivery to a route that names no endpoint (a label, not a tunable value).
const ROUTE_AREA = "webhook.route";

// One endpoint per provider (ADR 0069). The URL names the provider's registry route, and that provider's own secret must
// verify the delivery. Only that provider's verifier is offered the request, so a delivery signed by one provider cannot
// reach another provider's verifier. An unknown route is answered 404 Not Found, before any body is read or audited.
export async function POST(request: NextRequest, { params }: { params: Promise<{ route: string }> }) {
  const { route } = await params;
  const endpoint = webhookEndpoint(route);
  if (!endpoint) {
    // Reported before the 404, so a misdirected or probing delivery is visible in Sentry, not only absent from the audit trail.
    reportPaymentFault(new Error(`webhook route '${route}' names no endpoint with a reviewed verifier; answered 404 Not Found`), {
      area: ROUTE_AREA,
      level: "warning",
      tags: { path: "unknown_route" },
    });
    return NextResponse.json({ ok: false, error: "Not Found" }, { status: 404 });
  }
  const handler = createWebhookHandler(
    () => (endpoint.enabled ? [endpoint.adapter] : []),
    () => (endpoint.enabled ? [] : [endpoint.adapter]),
    endpoint.adapter.providerName,
  );
  return handler(request);
}
