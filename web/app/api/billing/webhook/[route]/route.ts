import { NextResponse, type NextRequest } from "next/server";
import { createWebhookHandler } from "../handler";
import { isRegistryRouteFault, webhookEndpoint } from "../verifiers";
import { reportPaymentFault } from "../../../../../../payments/src/fault_reporter";
import { GLOBAL } from "../../../../../../payments/src/settings_registry";
import { claimUnknownRouteReport } from "../unknown_route_dedupe";

export const runtime = "nodejs";

// Fault reporter area for a delivery to a route that names no endpoint (a label, not a tunable value).
const ROUTE_AREA = "webhook.route";

// The unknown-route message is a constant. Sentry groups events by message, and the route segment is attacker-controlled, so the
// segment travels only as a sanitised, truncated tag (routeTag below), never inside the message or the console line.
const UNKNOWN_ROUTE_MESSAGE = "webhook route names no endpoint with a reviewed verifier; answered 404 Not Found";

/** The route segment as a Sentry tag: every character outside [A-Za-z0-9_-] becomes "_", and the value is cut to the registry
 *  key route_tag_max_chars (the cap is read at call time, so the registry value applies on every request). */
function routeTag(route: string): string {
  return route.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, GLOBAL.payments.route_tag_max_chars);
}

// One endpoint per provider (ADR 0069). The URL names the provider's registry route, and that provider's own secret must
// verify the delivery. Only that provider's verifier is offered the request, so a delivery signed by one provider cannot
// reach another provider's verifier. An unknown route is answered 404 Not Found, before any body is read or audited.
export async function POST(request: NextRequest, { params }: { params: Promise<{ route: string }> }) {
  const { route } = await params;
  const endpoint = webhookEndpoint(route);
  if (!endpoint) {
    // Every unknown-route request is answered 404 Not Found. Sentry gets at most unknown_route_sentry_max_tags events per process
    // (one per distinct sanitised route tag, capped without eviction in unknown_route_dedupe.ts), so neither repeated routes nor
    // cycling distinct segments can flood the quota. The console line is written on every request.
    // A registry fault (a route two providers claim, or a provider with no reviewed verifier) was already reported once by
    // webhookEndpoint, so it is not reported again here.
    const tag = routeTag(route);
    if (!isRegistryRouteFault(route) && claimUnknownRouteReport(tag, GLOBAL.payments.unknown_route_sentry_max_tags)) {
      reportPaymentFault(new Error(UNKNOWN_ROUTE_MESSAGE), {
        area: ROUTE_AREA,
        level: "warning",
        tags: { path: "unknown_route", route: tag },
      });
    } else {
      // Already reported or per-process Sentry cap reached. The console line names no route, so the segment stays out of the log.
      console.warn(`[${ROUTE_AREA}] unknown route answered 404 Not Found (Sentry deduped/capped in this process)`);
    }
    return NextResponse.json({ ok: false, error: "Not Found" }, { status: 404 });
  }
  const handler = createWebhookHandler(
    () => (endpoint.enabled ? [endpoint.adapter] : []),
    () => (endpoint.enabled ? [] : [endpoint.adapter]),
    endpoint.adapter.providerName,
  );
  return handler(request);
}
