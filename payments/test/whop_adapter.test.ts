// Whop adapter: Standard Webhooks signatures are checked by the SDK helper; these tests sign payloads with the
// official standardwebhooks library, the same scheme Whop uses, so every case goes through real verification.
import { describe, it, expect } from "vitest";
import { Webhook } from "standardwebhooks";
import type { IncomingHttpHeaders } from "node:http";
import { whopProvider } from "../src/providers/whop.ts";

const SECRET = "ws_test_secret_value_for_unit_tests";
const MSG_ID = "msg_2Hh7cTest";

function signed(payload: object, secret = SECRET, tsSeconds = Math.floor(Date.now() / 1000)) {
  const raw = JSON.stringify(payload);
  // Whop's secret is used as its literal bytes, so the library key is the base64 of the secret (matches the SDK helper).
  const sig = new Webhook(Buffer.from(secret, "utf8").toString("base64")).sign(MSG_ID, new Date(tsSeconds * 1000), raw);
  const headers: IncomingHttpHeaders = {
    "webhook-id": MSG_ID,
    "webhook-timestamp": String(tsSeconds),
    "webhook-signature": sig,
  };
  return { raw: Buffer.from(raw, "utf8"), headers };
}

const usd = (amount: string) => ({ amount, currency: "usd", decimals: 2, display_decimals: 2 });
const localCurrency = (amount: string, code: string) => ({ amount, currency: code, decimals: 2, display_decimals: 2 });

// A US buyer paying in USD: subtotal 9.00, 14% tax 1.26, total 10.26.
const SALE = {
  type: "payment.succeeded",
  data: {
    id: "pay_test_001",
    subtotal: usd("9.00"),
    tax_amount: usd("1.26"),
    tax_behavior: "exclusive",
    total: usd("10.26"),
    usd_total: usd("10.26"),
    presentment_total: usd("10.26"),
    presentment_tax_amount: usd("1.26"),
    amount_after_fees: usd("7.91"),
    customer_email: "buyer@example.com",
    product_id: "prod_test_001",
    billing_address: { country: "US", city: "Austin", postal_code: "73301", state: "TX", line1: "1 Test St", line2: null, name: "Test Buyer" },
  },
};

// The same sale presented to a buyer whose location sets a different currency (adaptive pricing). Settlement is still USD.
const SALE_EGP_PRESENTED = {
  ...SALE,
  data: {
    ...SALE.data,
    id: "pay_test_egp_001",
    presentment_total: localCurrency("565.22", "egp"),
    presentment_tax_amount: localCurrency("69.41", "egp"),
  },
};

describe("whop adapter: signature", () => {
  it("accepts a correctly signed payment.succeeded and maps the sale", () => {
    const { raw, headers } = signed(SALE);
    const r = whopProvider.parseWebhook(headers, raw, SECRET);
    expect(r.ok).toBe(true);
    if (!r.ok || !("sale" in r)) throw new Error("expected a sale");
    expect(r.sale).toMatchObject({ sale_id: "pay_test_001", provider: "whop", product_id: "prod_test_001", amount_usd: 9, currency: "USD" });
    expect(r.sale.email_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(r.sale.buyer_email).toBe("buyer@example.com");
  });

  it("rejects a tampered body with 401", () => {
    const { raw, headers } = signed(SALE);
    const original = raw.toString("utf8");
    const edited = original.replace('"amount":"9.00"', '"amount":"0.01"');
    expect(edited).not.toBe(original); // guard: the tamper must actually change the body
    const tampered = Buffer.from(edited, "utf8");
    const r = whopProvider.parseWebhook(headers, tampered, SECRET);
    expect(r).toMatchObject({ ok: false, status: 401 });
  });

  it("rejects a wrong secret with 401", () => {
    const { raw, headers } = signed(SALE, "ws_some_other_secret");
    expect(whopProvider.parseWebhook(headers, raw, SECRET)).toMatchObject({ ok: false, status: 401 });
  });

  it("rejects missing signature headers with 401", () => {
    const { raw } = signed(SALE);
    expect(whopProvider.parseWebhook({}, raw, SECRET)).toMatchObject({ ok: false, status: 401 });
  });

  it("rejects a timestamp outside the tolerance window with 401", () => {
    const old = Math.floor(Date.now() / 1000) - 60 * 60;
    const { raw, headers } = signed(SALE, SECRET, old);
    expect(whopProvider.parseWebhook(headers, raw, SECRET)).toMatchObject({ ok: false, status: 401 });
  });

  it("fails closed with 500 when the secret is not configured", () => {
    const { raw, headers } = signed(SALE);
    expect(whopProvider.parseWebhook(headers, raw, undefined)).toMatchObject({ ok: false, status: 500 });
  });
});

describe("whop adapter: event mapping", () => {
  it("ignores a non-sale event with 202", () => {
    const { raw, headers } = signed({ type: "payment.pending", data: {} });
    expect(whopProvider.parseWebhook(headers, raw, SECRET)).toMatchObject({ ok: false, status: 202 });
  });

  it("refuses a non-USD settlement because the sale amount would be wrong", () => {
    const { raw, headers } = signed({ ...SALE, data: { ...SALE.data, subtotal: localCurrency("495.81", "eur") } });
    expect(whopProvider.parseWebhook(headers, raw, SECRET)).toMatchObject({ ok: false, status: 400 });
  });

  it("refuses a sale with no buyer email", () => {
    const { raw, headers } = signed({ ...SALE, data: { ...SALE.data, customer_email: null } });
    expect(whopProvider.parseWebhook(headers, raw, SECRET)).toMatchObject({ ok: false, status: 400 });
  });

  it("refuses a sale with no product id", () => {
    const { raw, headers } = signed({ ...SALE, data: { ...SALE.data, product_id: null } });
    expect(whopProvider.parseWebhook(headers, raw, SECRET)).toMatchObject({ ok: false, status: 400 });
  });

  it("refuses a negative subtotal", () => {
    const { raw, headers } = signed({ ...SALE, data: { ...SALE.data, subtotal: usd("-1.00") } });
    expect(whopProvider.parseWebhook(headers, raw, SECRET)).toMatchObject({ ok: false, status: 400 });
  });

  it("refuses a negative tax_amount with 400 and names the error", () => {
    const { raw, headers } = signed({ ...SALE, data: { ...SALE.data, tax_amount: usd("-0.50") } });
    const r = whopProvider.parseWebhook(headers, raw, SECRET);
    expect(r).toMatchObject({ ok: false, status: 400 });
    if (r.ok) throw new Error("expected rejection");
    expect(r.error).toMatch(/tax_amount/i);
    expect(r.error).toMatch(/negative/i);
  });

  it("refuses a negative presentment_tax_amount with 400 and names the error", () => {
    const { raw, headers } = signed({ ...SALE, data: { ...SALE.data, presentment_tax_amount: localCurrency("-1.00", "egp") } });
    const r = whopProvider.parseWebhook(headers, raw, SECRET);
    expect(r).toMatchObject({ ok: false, status: 400 });
    if (r.ok) throw new Error("expected rejection");
    expect(r.error).toMatch(/presentment_tax_amount/i);
    expect(r.error).toMatch(/negative/i);
  });

  it("refuses a bare-number subtotal, which is not the documented Money shape", () => {
    const { raw, headers } = signed({ ...SALE, data: { ...SALE.data, subtotal: 900 } });
    expect(whopProvider.parseWebhook(headers, raw, SECRET)).toMatchObject({ ok: false, status: 400 });
  });

  it("reads a Money string as major units: 1050.00 is one thousand fifty dollars, never cents", () => {
    const { raw, headers } = signed({ ...SALE, data: { ...SALE.data, subtotal: usd("1050.00") } });
    const r = whopProvider.parseWebhook(headers, raw, SECRET);
    expect(r.ok && "sale" in r ? r.sale.amount_usd : undefined).toBe(1050);
  });
});

describe("whop adapter: full sale snapshot", () => {
  it("records subtotal, tax, total, tax rate and the buyer-currency figures for a US USD sale", () => {
    const { raw, headers } = signed(SALE);
    const r = whopProvider.parseWebhook(headers, raw, SECRET);
    if (!r.ok || !("sale" in r)) throw new Error("expected a sale");
    expect(r.sale.sale_snapshot).toMatchObject({
      settlement_currency: "USD",
      subtotal_usd: 9,
      tax_usd: 1.26,
      total_usd: 10.26,
      usd_total: 10.26,
      tax_rate_pct: 14,
      tax_behavior: "exclusive",
      presentment_currency: "USD",
      presentment_total: 10.26,
      presentment_tax: 1.26,
      presentment_subtotal: 9,
      fx_rate_presentment_per_usd: 1,
      fx_rate_low: 1,
      fx_rate_high: 1,
      billing_country: "US",
      provider_payment_id: "pay_test_001",
    });
  });

  it("records the buyer-currency figures and the rate for a sale presented in a non-USD currency", () => {
    const { raw, headers } = signed(SALE_EGP_PRESENTED);
    const r = whopProvider.parseWebhook(headers, raw, SECRET);
    if (!r.ok || !("sale" in r)) throw new Error("expected a sale");
    expect(r.sale.amount_usd).toBe(9); // still the USD subtotal
    expect(r.sale.sale_snapshot).toMatchObject({
      settlement_currency: "USD",
      subtotal_usd: 9,
      tax_usd: 1.26,
      total_usd: 10.26,
      presentment_currency: "EGP",
      presentment_total: 565.22,
      presentment_tax: 69.41,
      presentment_subtotal: 495.81,
      fx_rate_presentment_per_usd: 55.0897, // midpoint 565.22 / 10.26, rounded to 4 dp for the column
      // Both amounts are rounded to cents, so the true rate is only pinned to this interval (about +/-0.05%).
      fx_rate_low: 55.062347,
      fx_rate_high: 55.117017,
      fx_rate_source: "derived from two rounded amounts; true rate lies in [fx_rate_low, fx_rate_high]; no quote on payment, exact rate not stored by Whop",
    });
  });

  it("derives the tax rate from the sale itself, so a rate change later cannot rewrite it", () => {
    const at785 = { ...SALE, data: { ...SALE.data, subtotal: usd("100.00"), tax_amount: usd("7.85"), total: usd("107.85"), usd_total: usd("107.85"), presentment_total: usd("107.85"), presentment_tax_amount: usd("7.85") } };
    const { raw, headers } = signed(at785);
    const r = whopProvider.parseWebhook(headers, raw, SECRET);
    if (!r.ok || !("sale" in r)) throw new Error("expected a sale");
    expect(r.sale.sale_snapshot?.tax_rate_pct).toBe(7.85);
  });
});

describe("whop adapter: any buyer, time to the millisecond, exact-precision rate", () => {
  it("accepts a non-US billing country and records it in the snapshot (no selling-country block)", () => {
    const { raw, headers } = signed({ ...SALE, data: { ...SALE.data, billing_address: { ...SALE.data.billing_address, country: "GB" } } });
    const r = whopProvider.parseWebhook(headers, raw, SECRET);
    if (!r.ok || !("sale" in r)) throw new Error("expected a sale");
    expect(r.sale.sale_snapshot?.billing_country).toBe("GB");
  });

  it("normalises lowercase billing_country to uppercase and stores null for empty or non-ISO values", () => {
    const lower = signed({ ...SALE, data: { ...SALE.data, billing_address: { ...SALE.data.billing_address, country: "gb" } } });
    const rLower = whopProvider.parseWebhook(lower.headers, lower.raw, SECRET);
    if (!rLower.ok || !("sale" in rLower)) throw new Error("expected a sale");
    expect(rLower.sale.sale_snapshot?.billing_country).toBe("GB");

    for (const bad of ["", "   ", "USA", "12", null, undefined]) {
      const { raw, headers } = signed({ ...SALE, data: { ...SALE.data, billing_address: { ...SALE.data.billing_address, country: bad } } });
      const r = whopProvider.parseWebhook(headers, raw, SECRET);
      if (!r.ok || !("sale" in r)) throw new Error("expected a sale");
      expect(r.sale.sale_snapshot?.billing_country).toBeNull();
    }
  });

  it("uses data.paid_at to the millisecond for the sale time", () => {
    const { raw, headers } = signed({ ...SALE, data: { ...SALE.data, paid_at: "2026-12-03T14:34:30.076Z" } });
    const r = whopProvider.parseWebhook(headers, raw, SECRET);
    if (!r.ok || !("sale" in r)) throw new Error("expected a sale");
    expect(r.sale.ts).toBe("2026-12-03T14:34:30.076Z");
    expect(r.sale.sale_snapshot).toMatchObject({ occurred_at: "2026-12-03T14:34:30.076Z", time_precision: "milliseconds" });
  });

  it("falls back to the webhook timestamp, and says so, when paid_at is absent", () => {
    const { raw, headers } = signed(SALE); // a fresh timestamp: a stale one would fail the signature tolerance check
    const r = whopProvider.parseWebhook(headers, raw, SECRET);
    if (!r.ok || !("sale" in r)) throw new Error("expected a sale");
    expect(r.sale.sale_snapshot).toMatchObject({ time_precision: "seconds" });
  });

  it("rounds the derived rate to 4 decimal places and points at quote_id for the exact rate", () => {
    const egpSale = { ...SALE, data: { ...SALE.data, presentment_total: localCurrency("565.22", "egp"), presentment_tax_amount: localCurrency("69.41", "egp"), quote_id: "pq_test_1" } };
    const { raw, headers } = signed(egpSale);
    const r = whopProvider.parseWebhook(headers, raw, SECRET);
    if (!r.ok || !("sale" in r)) throw new Error("expected a sale");
    expect(r.sale.sale_snapshot).toMatchObject({ fx_rate_presentment_per_usd: 55.0897, quote_id: "pq_test_1" });
    expect(String(r.sale.sale_snapshot?.fx_rate_source)).toContain("quote pq_test_1 lookup pending");
  });

  it("records no interval when the payload omits Money decimals, and says so", () => {
    const noDecimals = {
      ...SALE,
      data: {
        ...SALE.data,
        presentment_total: { amount: "565.22", currency: "egp" },
        total: { amount: "10.26", currency: "usd" },
      },
    };
    const { raw, headers } = signed(noDecimals);
    const r = whopProvider.parseWebhook(headers, raw, SECRET);
    if (!r.ok || !("sale" in r)) throw new Error("expected a sale");
    expect(r.sale.sale_snapshot).toMatchObject({ fx_rate_low: null, fx_rate_high: null });
    expect(String(r.sale.sale_snapshot?.fx_rate_source)).toContain("decimals missing");
  });
});
