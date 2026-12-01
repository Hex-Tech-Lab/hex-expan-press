import { createWebhookHandler } from "../../handler";
import { polarRoutableVerifiers, polarSwitchedOffVerifiers } from "../../verifiers";

// Polar PRODUCTION webhook endpoint. Verified only against POLAR_WEBHOOK_SECRET_PRODUCTION. A sandbox-signed delivery sent
// here fails verification (401), and a production event is booked only against a product whose checkout_mode is live.
export const runtime = "nodejs";

export const POST = createWebhookHandler(
  () => polarRoutableVerifiers("production"),
  () => polarSwitchedOffVerifiers("production"),
);
