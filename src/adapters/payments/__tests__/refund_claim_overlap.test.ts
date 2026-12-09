// Reproduction of the webhook identity defect. Two Standard Webhooks providers send the same headers (webhook-id,
// webhook-timestamp, webhook-signature), and both claim refund.created from the event type alone. The routing loop in
// process_billing_webhook.ts gives the delivery to the first adapter that claims it, so the other provider never sees
// a delivery it signed. These tests pin the owner for each list order. They fail until webhook identity comes from the
// per-provider endpoint and secret (ADR 0069), instead of from a shared claim.
import { describe, expect, it, vi } from "vitest";
import { Webhook } from "standardwebhooks";
import { PolarAdapter } from "../polar.adapter";
import { WhopAdapter } from "../whop.adapter";
import type { PaymentProviderSetting } from "../../../../payments/src/settings_registry.ts";

// Pins the inline registry defaults. A worktree's gitignored data/settings/providers.json can omit a provider (this one
// lists only one rail), which would make the claim depend on the local file rather than on the code under test.
vi.mock("../../../../payments/src/settings_registry.ts", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../../../payments/src/settings_registry.ts")>();
  const defaults = real.DEFAULT_PAYMENT_PROVIDERS as Record<string, PaymentProviderSetting>;
  return { ...real, paymentProviderSetting: (name: string) => defaults[name] };
});

const WHOP_SECRET = "fixture-whop-webhook-secret-unit-only";
const OTHER_SECRET = "fixture-other-webhook-secret-unit-only";

function signedRefund(secret: string) {
  const raw = JSON.stringify({ type: "refund.created", data: { id: "ref_overlap_fixture" } });
  const ts = Math.floor(Date.now() / 1000);
  const id = "msg_refund_overlap_1";
  const signature = new Webhook(Buffer.from(secret, "utf8").toString("base64")).sign(id, new Date(ts * 1000), raw);
  return {
    raw,
    headers: { "webhook-id": id, "webhook-timestamp": String(ts), "webhook-signature": signature } as Record<string, string>,
  };
}

/** The provider the routing loop would hand this delivery to, given the adapter list order. */
function routedTo(adapters: Array<PolarAdapter | WhopAdapter>, headers: Record<string, string>, raw: string): string | undefined {
  return adapters.find((a) => a.canHandleWebhook(headers, raw))?.providerName;
}

describe("refund.created signed by Whop is routed to Whop", () => {
  it("when the other Standard Webhooks provider is listed first", () => {
    const { raw, headers } = signedRefund(WHOP_SECRET);
    expect(routedTo([new PolarAdapter(), new WhopAdapter()], headers, raw)).toBe("whop");
  });
});

describe("refund.created signed by the other provider is routed to that provider", () => {
  it("when Whop is listed first", () => {
    const { raw, headers } = signedRefund(OTHER_SECRET);
    expect(routedTo([new WhopAdapter(), new PolarAdapter()], headers, raw)).toBe("polar");
  });
});
