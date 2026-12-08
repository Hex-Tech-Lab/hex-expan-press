// The production Whop route (/api/billing/webhook/whop) while Whop is switched off. A genuine, signed Whop sale is recorded for
// manual review as WEBHOOK_PROVIDER_SWITCHED_OFF. The route acknowledges a verified terminal reject (acknowledgeVerifiedRejects),
// so the answer is 200 once that row is written, and 503 with Retry-After when it is not. Nothing is processed as a sale.
// The shared-route suite (whop_switched_off_attribution.test.ts) pins the generic 400 contract and does not cover this route.
import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import type { NextRequest } from "next/server";
import { Webhook } from "standardwebhooks";

const inserts = vi.hoisted(() => [] as Array<Record<string, unknown>>);
const auditWriteError = vi.hoisted(() => ({ message: null as string | null }));

// Capture audit_log writes without a database. auditWriteError.message set = the write fails with that error.
vi.mock("@supabase/supabase-js", () => ({
  createClient: () => ({
    from: () => ({
      insert: (row: Record<string, unknown>) => {
        inserts.push({ ...row, op: "insert" });
        return { abortSignal: async () => (auditWriteError.message ? { error: { message: auditWriteError.message } } : { error: null }) };
      },
      upsert: (row: Record<string, unknown>) => {
        inserts.push({ ...row, op: "upsert" });
        return { abortSignal: async () => (auditWriteError.message ? { error: { message: auditWriteError.message } } : { error: null }) };
      },
    }),
  }),
}));

// Whop is switched off for this suite. Whop is on in the phase-one defaults. routeVerifiers and isEnabledPaymentProvider both
// read PAYMENT_PROVIDERS[name].enabled, so the switch is set on the registry object itself.
vi.mock("../../../../../../payments/src/settings_registry", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../../../../payments/src/settings_registry")>();
  return {
    ...actual,
    PAYMENT_PROVIDERS: { ...actual.PAYMENT_PROVIDERS, whop: { ...actual.PAYMENT_PROVIDERS.whop, enabled: false } },
  };
});

import { POST as whopPost } from "../whop/route";

const asNextRequest = (req: Request): NextRequest => req as unknown as NextRequest;
const SECRET = "whop-route-switched-off-test-secret";
const MSG_ID = "msg_whop_route_off_0001";
const URL_ = "http://localhost:3000/api/billing/webhook/whop";

const usd = (amount: string) => ({ amount, currency: "usd", decimals: 2, display_decimals: 2 });
const PAYLOAD = JSON.stringify({
  type: "payment.succeeded",
  data: {
    id: "pay_whop_route_off_0001",
    subtotal: usd("9.00"),
    tax_amount: usd("1.26"),
    tax_behavior: "exclusive",
    total: usd("10.26"),
    usd_total: usd("10.26"),
    customer_email: "buyer@example.com",
    product_id: "prod_whop_route_off_0001",
    paid_at: "2026-12-03T14:34:30.076Z",
    billing_address: { country: "US", city: "Austin", postal_code: "73301", state: "TX", line1: "1 Test St", line2: null, name: "Test Buyer" },
  },
});

/** Standard Webhooks headers for the Whop secret. */
function whopHeaders(payload: string): Record<string, string> {
  const ts = Math.floor(Date.now() / 1000);
  const sig = new Webhook(Buffer.from(SECRET, "utf8").toString("base64")).sign(MSG_ID, new Date(ts * 1000), payload);
  return { "webhook-id": MSG_ID, "webhook-timestamp": String(ts), "webhook-signature": sig };
}

function post(headers: Record<string, string>, body: string) {
  return whopPost(asNextRequest(new Request(URL_, { method: "POST", headers: { "content-type": "application/json", ...headers }, body })));
}

describe("production Whop route while switched off: a recorded sale is acknowledged, an unrecorded one is retried", () => {
  beforeEach(() => {
    inserts.length = 0;
    auditWriteError.message = null;
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("VERCEL_ENV", "preview");
    vi.stubEnv("WHOP_SANDBOX_WEBHOOK_SECRET", SECRET);
    vi.stubEnv("SUPABASE_URL", "https://example.supabase.test");
    vi.stubEnv("SUPABASE_SECRET_KEY", "test-only-not-a-secret");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    auditWriteError.message = null;
  });

  it("a genuine signed Whop sale with its review row written: 200 {quarantined: true}, one WEBHOOK_PROVIDER_SWITCHED_OFF row", async () => {
    const res = await post(whopHeaders(PAYLOAD), PAYLOAD);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, quarantined: true });
    expect(res.headers.get("Retry-After")).toBeNull();
    expect(inserts).toHaveLength(1);
    expect(inserts[0]).toMatchObject({
      event: "WEBHOOK_PROVIDER_SWITCHED_OFF",
      details: { provider: "whop", reason: "provider_switched_off", sale_id: "pay_whop_route_off_0001" },
    });
  });

  it("a genuine signed Whop sale whose review row cannot be written: 503 with Retry-After, never 200 or 400", async () => {
    auditWriteError.message = "audit_log unavailable";
    const res = await post(whopHeaders(PAYLOAD), PAYLOAD);
    expect(res.status).toBe(503);
    expect(res.headers.get("Retry-After")).toMatch(/^\d+$/);
    expect(await res.json()).toEqual({ ok: false, error: "Temporarily unavailable — retry" });
  });
});
