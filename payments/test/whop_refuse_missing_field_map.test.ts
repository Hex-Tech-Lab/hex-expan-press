// parseWebhook refuses with 500 when the registry has no field_map for Whop, instead of reading every field as absent.
// The registry is replaced for this file only.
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
      return { ...setting, field_map: undefined };
    },
  };
});

const { whopProvider } = await import("../src/providers/whop.ts");

const SECRET = "ws_test_secret_value_for_unit_tests";
const usd = (amount: string) => ({ amount, currency: "usd", decimals: 2, display_decimals: 2 });
const SALE = {
  type: "payment.succeeded",
  data: {
    id: "pay_map_001",
    subtotal: usd("9.00"),
    total: usd("9.00"),
    customer_email: "buyer@example.com",
    product_id: "prod_map_001",
  },
};

describe("whop parseWebhook: no field_map in the registry", () => {
  it("refuses with 500 and names field_map, instead of reading every field as absent", () => {
    const raw = Buffer.from(JSON.stringify(SALE), "utf8");
    const tsSeconds = Math.floor(Date.now() / 1000);
    const sig = new Webhook(Buffer.from(SECRET, "utf8").toString("base64")).sign("msg_map", new Date(tsSeconds * 1000), raw.toString("utf8"));
    const headers: IncomingHttpHeaders = { "webhook-id": "msg_map", "webhook-timestamp": String(tsSeconds), "webhook-signature": sig };
    const r = whopProvider.parseWebhook(headers, raw, SECRET);
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error("expected a refusal");
    expect(r.status).toBe(500);
    expect(r.error).toContain("field_map");
  });
});
