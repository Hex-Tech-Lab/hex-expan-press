// Whop provider_mode: every Whop sale carries the environment from the settings registry, and a missing or unknown
// value refuses the sale. The sale is signed with the standardwebhooks library, the same scheme Whop uses.
import { describe, it, expect } from "vitest";
import { Webhook } from "standardwebhooks";
import type { IncomingHttpHeaders } from "node:http";
import { whopProvider, resolveProviderMode } from "../src/providers/whop.ts";

const SECRET = "ws_test_secret_value_for_unit_tests";
const MSG_ID = "msg_2Hh7cProviderMode";

function signed(payload: object) {
  const tsSeconds = Math.floor(Date.now() / 1000);
  const raw = JSON.stringify(payload);
  const sig = new Webhook(Buffer.from(SECRET, "utf8").toString("base64")).sign(MSG_ID, new Date(tsSeconds * 1000), raw);
  const headers: IncomingHttpHeaders = {
    "webhook-id": MSG_ID,
    "webhook-timestamp": String(tsSeconds),
    "webhook-signature": sig,
  };
  return { raw: Buffer.from(raw, "utf8"), headers };
}

const usd = (amount: string) => ({ amount, currency: "usd", decimals: 2, display_decimals: 2 });

const SALE = {
  type: "payment.succeeded",
  data: {
    id: "pay_mode_001",
    subtotal: usd("9.00"),
    tax_amount: usd("1.26"),
    tax_behavior: "exclusive",
    total: usd("10.26"),
    usd_total: usd("10.26"),
    presentment_total: usd("10.26"),
    presentment_tax_amount: usd("1.26"),
    amount_after_fees: usd("7.91"),
    customer_email: "buyer@example.com",
    product_id: "prod_mode_001",
    billing_address: { country: "US", city: "Austin", postal_code: "73301", state: "TX", line1: "1 Test St", line2: null, name: "Test Buyer" },
  },
};

describe("resolveProviderMode: fails closed on anything but live or sandbox", () => {
  it("returns sandbox and live as written", () => {
    expect(resolveProviderMode({ provider_mode: "sandbox" })).toBe("sandbox");
    expect(resolveProviderMode({ provider_mode: "live" })).toBe("live");
  });

  it("returns null when the setting is missing or has no provider_mode", () => {
    expect(resolveProviderMode(undefined)).toBeNull();
    expect(resolveProviderMode({})).toBeNull();
  });

  it("returns null for an empty, misspelled or non-string value", () => {
    expect(resolveProviderMode({ provider_mode: "" })).toBeNull();
    expect(resolveProviderMode({ provider_mode: "test" })).toBeNull();
    expect(resolveProviderMode({ provider_mode: "Sandbox" })).toBeNull();
    expect(resolveProviderMode({ provider_mode: 42 })).toBeNull();
  });
});

describe("whop sale: a malformed tax amount is refused, never booked as zero tax", () => {
  it("refuses a tax_amount that is present but not a Money value, with 400", () => {
    const bad = { ...SALE, data: { ...SALE.data, tax_amount: { amount: "one dollar", currency: "usd", decimals: 2, display_decimals: 2 } } };
    const { raw, headers } = signed(bad);
    const r = whopProvider.parseWebhook(headers, raw, SECRET);
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error("expected a refusal");
    expect(r.status).toBe(400);
    expect(r.error).toContain("invalid data.tax_amount.amount");
  });
});

describe("whop sale: provider_mode comes from the registry", () => {
  it("stamps the registry's sandbox mode on a verified sale", () => {
    const { raw, headers } = signed(SALE);
    const r = whopProvider.parseWebhook(headers, raw, SECRET);
    expect(r.ok).toBe(true);
    if (!r.ok || !("sale" in r)) throw new Error("expected a sale");
    expect(r.sale.provider_mode).toBe("sandbox");
  });
});
