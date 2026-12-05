import { createWebhookHandler } from "../handler";
import { routeVerifiers } from "../verifiers";

export const runtime = "nodejs";

// Per-provider route. The path segment is the registry `route` for Whop ("whop"), so the provider is named by the URL and
// the Whop connector's signature check is the only evidence of identity. No other connector is offered this request.
// Routable while Whop is switched on; switched off, a signed delivery is recorded for manual review instead of processed.
export const POST = createWebhookHandler(
  () => routeVerifiers("whop").routable,
  () => routeVerifiers("whop").switchedOff,
);
