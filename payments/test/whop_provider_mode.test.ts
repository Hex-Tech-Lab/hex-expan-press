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
    expect(r.error).toContain("invalid data.tax_amount");
  });
});

describe("whop sale: a bare-number or null tax amount", () => {
  it("refuses a bare-number tax_amount, which is not the documented Money shape", () => {
    const bad = { ...SALE, data: { ...SALE.data, tax_amount: { amount: 126, currency: "usd", decimals: 2, display_decimals: 2 } } };
    const { raw, headers } = signed(bad);
    const r = whopProvider.parseWebhook(headers, raw, SECRET);
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error("expected a refusal");
    expect(r.status).toBe(400);
  });

  it("refuses an empty tax_amount object with 400, never zero tax", () => {
    const partial = { ...SALE, data: { ...SALE.data, tax_amount: {} } };
    const { raw, headers } = signed(partial);
    const r = whopProvider.parseWebhook(headers, raw, SECRET);
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error("expected a refusal");
    expect(r.status).toBe(400);
    expect(r.error).toContain("invalid data.tax_amount");
  });

  it("refuses a tax_amount in a currency other than USD, because settlement is USD", () => {
    const eur = { ...SALE, data: { ...SALE.data, tax_amount: { amount: "1.26", currency: "eur", decimals: 2, display_decimals: 2 } } };
    const { raw, headers } = signed(eur);
    const r = whopProvider.parseWebhook(headers, raw, SECRET);
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error("expected a refusal");
    expect(r.error).toContain("tax must be USD");
  });

  it("books a null tax_amount as zero tax: the field is absent, not malformed", () => {
    const nullTax = { ...SALE, data: { ...SALE.data, tax_amount: null } };
    const { raw, headers } = signed(nullTax);
    const r = whopProvider.parseWebhook(headers, raw, SECRET);
    expect(r.ok).toBe(true);
    if (!r.ok || !("sale" in r)) throw new Error("expected a sale");
    expect(r.sale.sale_snapshot?.tax_usd).toBe(0);
  });
});

describe("whop sale: a sandbox registry entry never books a sale on production", () => {
  it("refuses a sandbox sale with 500 when VERCEL_ENV is production, and restores the env afterwards", () => {
    const before = process.env.VERCEL_ENV;
    process.env.VERCEL_ENV = "production";
    try {
      const { raw, headers } = signed(SALE);
      const r = whopProvider.parseWebhook(headers, raw, SECRET);
      expect(r.ok).toBe(false);
      if (r.ok) throw new Error("expected a refusal");
      expect(r.status).toBe(500);
      expect(r.error).toContain("refused on the production deployment");
    } finally {
      if (before === undefined) delete process.env.VERCEL_ENV;
      else process.env.VERCEL_ENV = before;
    }
  });
});

describe("whop sale: the sandbox refusal covers every production runtime, not only Vercel", () => {
  const ENV_KEYS = ["VERCEL_ENV", "NODE_ENV"] as const;
  function withEnv(env: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>>, run: () => void): void {
    const before = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
    try {
      for (const k of ENV_KEYS) {
        if (env[k] === undefined) delete process.env[k];
        else process.env[k] = env[k];
      }
      run();
    } finally {
      for (const k of ENV_KEYS) {
        if (before[k] === undefined) delete process.env[k];
        else process.env[k] = before[k];
      }
    }
  }

  it("refuses a sandbox sale when NODE_ENV is production and VERCEL_ENV is unset (non-Vercel production)", () => {
    withEnv({ VERCEL_ENV: undefined, NODE_ENV: "production" }, () => {
      const { raw, headers } = signed(SALE);
      const r = whopProvider.parseWebhook(headers, raw, SECRET);
      expect(r.ok).toBe(false);
      if (r.ok) throw new Error("expected a refusal");
      expect(r.status).toBe(500);
      expect(r.error).toContain("refused on the production deployment");
    });
  });

  it("does not refuse a sandbox sale on a Vercel preview, which is a non-production runtime", () => {
    withEnv({ VERCEL_ENV: "preview", NODE_ENV: "production" }, () => {
      const { raw, headers } = signed(SALE);
      const r = whopProvider.parseWebhook(headers, raw, SECRET);
      expect(r.ok === false && String(r.error).includes("refused on the production deployment")).toBe(false);
    });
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
