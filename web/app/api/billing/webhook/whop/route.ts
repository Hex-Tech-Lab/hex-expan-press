import { createWebhookHandler } from "../handler";
import { routeVerifiers } from "../verifiers";

export const runtime = "nodejs";

// Per-provider route. The path segment is the registry `route` for Whop ("whop"), so the URL names the provider and no
// other connector is offered the request. The Whop connector must still claim the delivery (canHandleWebhook: a Standard
// Webhooks signature header and a sale or refund event type) and verify it (parseAndValidateWebhook) before anything is
// processed. An unclaimed delivery is refused with 400 and writes no row. A claimed delivery that fails verification
// returns 401 for an invalid signature, or 500 for an internal verification fault (the provider retries). A signed
// delivery that fails the schema or money checks is a terminal 400 and is quarantined.
// Routable while Whop is switched on; switched off, a claimed delivery is recorded for manual review instead of processed.
export const POST = createWebhookHandler(
  () => routeVerifiers("whop").routable,
  () => routeVerifiers("whop").switchedOff,
);
