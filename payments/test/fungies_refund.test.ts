import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { createHmac, randomBytes } from "node:crypto";
import { fungiesProvider } from "../src/providers/fungies.ts";
import { TEST_SUPABASE_PROJECT_REF } from "../src/settings_registry.ts";

const SECRET = "unit-test-hmac-key-not-a-real-secret";

function signed(body: Record<string, unknown>) {
  const raw = Buffer.from(JSON.stringify(body), "utf8");
  const sig = createHmac("sha256", SECRET).update(raw).digest("hex");
  return { raw, headers: { "x-fngs-signature": `sha256_${sig}` } as Record<string, string> };
}

function parse(body: Record<string, unknown>) {
  const { raw, headers } = signed(body);
  return fungiesProvider.parseWebhook(headers, raw, SECRET);
}

function refundBody(saleId: string | undefined) {
  const payment: Record<string, unknown> = { id: saleId ?? undefined, value: 1900, currency: "USD", currencyDecimals: 2, createdAt: 1759000000000 };
  return {
    id: `evt-${randomBytes(4).toString("hex")}`,
    type: "payment_refunded",
    data: { items: [], order: { id: "ord_x", createdAt: 1759000000000 }, payment },
  };
}

// Scoped env stub (restored after each test) — never leaks into other suites.
beforeEach(() => {
  vi.stubEnv("FUNGIES_WEBHOOK_SECRET", SECRET);
  // Pin VERCEL_ENV and SUPABASE_URL to unset so the default path never depends on the host build environment.
  vi.stubEnv("VERCEL_ENV", "");
  vi.stubEnv("SUPABASE_URL", "");
});
afterEach(() => {
  vi.unstubAllEnvs();
});

describe("fungies payment_refunded (translator-only — emits amount_unverifiable, engine routes to manual review)", () => {
  it("parses a full-shape refund event with amount_unverifiable=true and mapped sale id", () => {
    const r = parse(refundBody("pay_001"));
    expect(r.ok).toBe(true);
    if (r.ok && "refund" in r) {
      expect(r.refund).toEqual({
        provider: "fungies",
        sale_id: "pay_001",
        ts: "2025-09-27T19:06:40.000Z",
        amount_unverifiable: true,
      });
    }
  });

  it("falls back to data.order.id when data.payment.id is absent", () => {
    const body = refundBody(undefined);
    (body.data as Record<string, unknown>).order = { id: "order_fallback", createdAt: 1759000000000 };
    (body.data as Record<string, unknown>).payment = undefined;
    const r = parse(body);
    expect(r.ok).toBe(true);
    if (r.ok && "refund" in r) {
      expect(r.refund.sale_id).toBe("order_fallback");
      expect(r.refund.amount_unverifiable).toBe(true);
    }
  });

  it("rejects a refund with missing sale id (400 — refund cannot be linked to a recorded sale)", () => {
    const body = refundBody(undefined);
    (body.data as Record<string, unknown>).order = { createdAt: 1759000000000 };
    const r = parse(body);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.status).toBe(400);
      expect(r.error).toBe("payment_refunded missing data.payment.id — refund cannot be linked to a recorded sale");
    }
  });
});

describe("fungies provider_mode (F-09)", () => {
  function saleBody(testMode?: unknown): Record<string, unknown> {
    return {
      id: "evt_mode_1",
      type: "payment_success",
      ...(testMode !== undefined ? { testMode } : {}),
      data: {
        items: [{ customFields: { product_id: "p1" } }],
        payment: { id: "pay_mode_1", value: 3900, currency: "USD", currencyDecimals: 2, createdAt: 1759000000000 },
        user: { email: "buyer@example.com" },
      },
    };
  }

  it("explicit testMode=false sets provider_mode to 'live'", () => {
    const r = parse(saleBody(false));
    expect(r.ok).toBe(true);
    if (!r.ok || !("sale" in r)) throw new Error("expected sale");
    expect(r.sale.provider_mode).toBe("live");
  });

  it.each([undefined, null, "false", 0])("missing or non-boolean testMode (%j) leaves provider_mode unset", (testModeVal) => {
    const body = saleBody();
    if (testModeVal !== undefined) body.testMode = testModeVal;
    const r = parse(body);
    expect(r.ok).toBe(true);
    if (!r.ok || !("sale" in r)) throw new Error("expected sale");
    expect(r.sale.provider_mode).toBeUndefined();
    expect(r.sale.provider_mode).not.toBe("live");
    expect("provider_mode" in r.sale).toBe(false);
  });

  it("testMode=true is refused 202 and never emits a live sale", () => {
    const r = parse(saleBody(true));
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error("expected refusal");
    expect(r.status).toBe(202);
  });

  it("preview + testMode=true records the sale with provider_mode 'sandbox' (never 'live')", () => {
    vi.stubEnv("VERCEL_ENV", "preview");
    vi.stubEnv("SUPABASE_URL", `https://${TEST_SUPABASE_PROJECT_REF}.supabase.co`);
    const r = parse(saleBody(true));
    expect(r.ok).toBe(true);
    if (!r.ok || !("sale" in r)) throw new Error("expected sale");
    expect(r.sale.provider_mode).toBe("sandbox");
    expect(r.sale.sale_id).toBe("pay_mode_1");
  });

  it("preview with surrounding whitespace (' preview ') still counts as preview", () => {
    vi.stubEnv("VERCEL_ENV", " preview ");
    vi.stubEnv("SUPABASE_URL", `https://${TEST_SUPABASE_PROJECT_REF}.supabase.co`);
    const r = parse(saleBody(true));
    expect(r.ok).toBe(true);
    if (!r.ok || !("sale" in r)) throw new Error("expected sale");
    expect(r.sale.provider_mode).toBe("sandbox");
  });

  it.each(["production", "development", "preview-ish"])("VERCEL_ENV=%j + testMode=true is refused 202", (env) => {
    vi.stubEnv("VERCEL_ENV", env);
    const r = parse(saleBody(true));
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error("expected refusal");
    expect(r.status).toBe(202);
  });

  it("unset VERCEL_ENV + testMode=true is refused 202", () => {
    vi.stubEnv("VERCEL_ENV", "");
    const r = parse(saleBody(true));
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error("expected refusal");
    expect(r.status).toBe(202);
  });

  it("preview + testMode=true refund is still refused 202 (refunds carry no provider mode)", () => {
    vi.stubEnv("VERCEL_ENV", "preview");
    vi.stubEnv("SUPABASE_URL", `https://${TEST_SUPABASE_PROJECT_REF}.supabase.co`);
    const r = parse({ ...refundBody("pay_sandbox_refund"), testMode: true });
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error("expected refusal");
    expect(r.status).toBe(202);
  });

  it("explicit testMode=false stays 'live' on preview and production alike", () => {
    for (const env of ["preview", "production", ""]) {
      vi.stubEnv("VERCEL_ENV", env);
      const r = parse(saleBody(false));
      expect(r.ok).toBe(true);
      if (!r.ok || !("sale" in r)) throw new Error("expected sale");
      expect(r.sale.provider_mode).toBe("live");
    }
  });
});
