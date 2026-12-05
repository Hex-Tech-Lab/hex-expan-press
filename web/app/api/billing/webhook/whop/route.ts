import { createWebhookHandler } from "../handler";
import { routeVerifiers } from "../verifiers";

export const runtime = "nodejs";

// Per-provider route. The path segment is the registry `route` for Whop ("whop"), so the URL names the provider and no
// other connector is offered the request. The Whop connector must still claim the delivery (canHandleWebhook: a Standard
// Webhooks signature header and a payment.succeeded body) and verify it (parseAndValidateWebhook) before anything is
// processed. A delivery that fails either check is refused with 400 and writes no row.
// Routable while Whop is switched on; switched off, a claimed delivery is recorded for manual review instead of processed.
export const POST = createWebhookHandler(
  () => routeVerifiers("whop").routable,
  () => routeVerifiers("whop").switchedOff,
);
