// A genuine signed Whop sale for the switched-off Whop rail is recorded for manual review as WEBHOOK_PROVIDER_SWITCHED_OFF
// with provider "whop". Polar and Whop both send Standard Webhooks headers, so the audit row must name the rail that
// verified the delivery. It must never be attributed to Polar, which the header alone used to imply.
import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import type { NextRequest } from "next/server";
import { Webhook } from "standardwebhooks";
import { POST as billingPost } from "./shared-route-handler";

const inserts = vi.hoisted(() => [] as Array<Record<string, unknown>>);

// Capture audit_log inserts without a database. The route only reaches Supabase on the audit path.
vi.mock("@supabase/supabase-js", () => ({
  createClient: () => ({
    from: () => ({
      insert: (row: Record<string, unknown>) => {
        inserts.push({ ...row, op: "insert" });
        return { abortSignal: async () => ({ error: null }) };
      },
      upsert: (row: Record<string, unknown>) => {
        inserts.push({ ...row, op: "upsert" });
        return { abortSignal: async () => ({ error: null }) };
      },
    }),
  }),
}));

// Whop is switched off for this suite: the rail under test is the switched-off one. Whop is on in the phase-one defaults.
vi.mock("../../../../../../payments/src/settings_registry", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../../../../payments/src/settings_registry")>();
  return {
    ...actual,
    isEnabledPaymentProvider: (name: string) => (name === "whop" ? false : actual.isEnabledPaymentProvider(name)),
  };
});

const asNextRequest = (req: Request): NextRequest => req as unknown as NextRequest;
const SECRET = "whop-switched-off-attribution-test-secret";
const MSG_ID = "msg_whop_off_attr_0001";
const URL_ = "http://localhost:3000/api/billing/webhook";

const usd = (amount: string) => ({ amount, currency: "usd", decimals: 2, display_decimals: 2 });
const PAYLOAD = JSON.stringify({
  type: "payment.succeeded",
  data: {
    id: "pay_whop_off_attr_0001",
    subtotal: usd("9.00"),
    tax_amount: usd("1.26"),
    tax_behavior: "exclusive",
    total: usd("10.26"),
    usd_total: usd("10.26"),
    customer_email: "buyer@example.com",
    product_id: "prod_whop_off_attr_0001",
    paid_at: "2026-12-03T14:34:30.076Z",
    billing_address: { country: "US", city: "Austin", postal_code: "73301", state: "TX", line1: "1 Test St", line2: null, name: "Test Buyer" },
  },
});

/** Standard Webhooks headers for the Whop secret, signed the way the Whop adapter's own tests sign them. */
function whopHeaders(payload: string): Record<string, string> {
  const ts = Math.floor(Date.now() / 1000);
  const sig = new Webhook(Buffer.from(SECRET, "utf8").toString("base64")).sign(MSG_ID, new Date(ts * 1000), payload);
  return { "webhook-id": MSG_ID, "webhook-timestamp": String(ts), "webhook-signature": sig };
}

function post(headers: Record<string, string>, body: string) {
  return billingPost(asNextRequest(new Request(URL_, { method: "POST", headers: { "content-type": "application/json", ...headers }, body })));
}

describe("switched-off Whop rail: the audit row names Whop, not Polar", () => {
  beforeEach(() => {
    inserts.length = 0;
    // A Vercel preview is a money path (Supabase is required) and a non-production runtime (a sandbox rail may book there).
    // NODE_ENV=production would now refuse the sandbox sale on any production runtime, as it should.
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("VERCEL_ENV", "preview");
    vi.stubEnv("WHOP_SANDBOX_WEBHOOK_SECRET", SECRET);
    vi.stubEnv("SUPABASE_URL", "https://example.supabase.test");
    vi.stubEnv("SUPABASE_SECRET_KEY", "test-only-not-a-secret");
  });
  afterEach(() => vi.unstubAllEnvs());

  it("a genuine signed Whop sale: 400, one WEBHOOK_PROVIDER_SWITCHED_OFF row attributed to whop", async () => {
    const res = await post(whopHeaders(PAYLOAD), PAYLOAD);
    expect(res.status).toBe(400);
    expect(inserts).toHaveLength(1);
    expect(inserts[0]).toMatchObject({
      event: "WEBHOOK_PROVIDER_SWITCHED_OFF",
      details: { provider: "whop", reason: "provider_switched_off", sale_id: "pay_whop_off_attr_0001" },
    });
    expect(inserts[0]).toMatchObject({
      idempotency_key: expect.stringMatching(/^WEBHOOK_PROVIDER_SWITCHED_OFF:whop:[0-9a-f]{64}$/),
    });
  });
});
