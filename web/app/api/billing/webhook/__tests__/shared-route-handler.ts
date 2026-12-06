// Test-only. The shared billing webhook endpoint (../route.ts) is retired and answers 410 Gone. These suites pin the shared
// handler's contract (every routable and switched-off verifier, the body cap, the audit and quarantine paths), so they
// build the same handler the retired route used, without serving it. Production traffic never reaches this module.
import { createWebhookHandler } from "../handler";
import { routableVerifiers, switchedOffVerifiers } from "../verifiers";

// Polar and Whop both claim refund.created by event type. The retired shared route ran Polar first, so a Polar refund was
// never taken by the Whop connector. Production has no shared handler any more (each provider has its own route); this
// order keeps the shared-route suites testing the same precedence.
const polarFirst = (a: { providerName: string }, b: { providerName: string }) =>
  Number(b.providerName === "polar") - Number(a.providerName === "polar");

export const POST = createWebhookHandler(
  () => routableVerifiers().sort(polarFirst),
  () => switchedOffVerifiers().sort(polarFirst),
);
