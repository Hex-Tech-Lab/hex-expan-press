import { createWebhookHandler } from "../../handler";
import { polarRoutableVerifiers, polarSwitchedOffVerifiers } from "../../verifiers";

// Polar SANDBOX webhook endpoint. Verified only against POLAR_WEBHOOK_SECRET_SANDBOX. A production-signed delivery sent
// here fails verification (401), and a sandbox event is booked only against a product whose checkout_mode is sandbox.
export const runtime = "nodejs";

export const POST = createWebhookHandler(
  () => polarRoutableVerifiers("sandbox"),
  () => polarSwitchedOffVerifiers("sandbox"),
);
