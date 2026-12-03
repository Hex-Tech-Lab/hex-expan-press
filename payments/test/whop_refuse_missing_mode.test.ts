// parseWebhook refuses with 500 when the registry has no provider_mode for Whop. The registry is replaced for this
// file only, so the real settings stay untouched everywhere else.
import { describe, it, expect, vi } from "vitest";
import { Webhook } from "standardwebhooks";
import type { IncomingHttpHeaders } from "node:http";

vi.mock("../src/settings_registry.ts", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/settings_registry.ts")>();
  return {
    ...real,
    paymentProviderSetting: (name: string) => {
      const setting = real.paymentProviderSetting(name);
      if (name !== "whop" || !setting) return setting;
      return { ...setting, provider_mode: undefined };
    },
  };
});

const { whopProvider } = await import("../src/providers/whop.ts");

const SECRET = "ws_test_secret_value_for_unit_tests";
const usd = (amount: string) => ({ amount, currency: "usd", decimals: 2, display_decimals: 2 });
const SALE = {
  type: "payment.succeeded",
  data: {
    id: "pay_refuse_001",
    subtotal: usd("9.00"),
    tax_amount: usd("0.00"),
    tax_behavior: "exclusive",
    total: usd("9.00"),
    usd_total: usd("9.00"),
    presentment_total: usd("9.00"),
    presentment_tax_amount: usd("0.00"),
    customer_email: "buyer@example.com",
    product_id: "prod_refuse_001",
  },
};

function signed(payload: object) {
  const tsSeconds = Math.floor(Date.now() / 1000);
  const raw = JSON.stringify(payload);
  const sig = new Webhook(Buffer.from(SECRET, "utf8").toString("base64")).sign("msg_refuse", new Date(tsSeconds * 1000), raw);
  const headers: IncomingHttpHeaders = { "webhook-id": "msg_refuse", "webhook-timestamp": String(tsSeconds), "webhook-signature": sig };
  return { raw: Buffer.from(raw, "utf8"), headers };
}

describe("whop parseWebhook: no provider_mode in the registry", () => {
  it("refuses a verified sale with 500 and names provider_mode, booking nothing", () => {
    const { raw, headers } = signed(SALE);
    const r = whopProvider.parseWebhook(headers, raw, SECRET);
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error("expected a refusal");
    expect(r.status).toBe(500);
    expect(r.error).toContain("provider_mode");
  });
});
