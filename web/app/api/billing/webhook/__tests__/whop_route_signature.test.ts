// Signature handling on the per-provider Whop route, /api/billing/webhook/whop. A sale-shaped body with a wrong signature is
// a client fault: refused 401 Unauthorized, nothing recorded, and not reported to Sentry as a server fault. A sale-shaped
// body with no signature header is not claimed by the Whop connector, so it is refused 400 Bad Request and writes no row.
import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import type { NextRequest } from "next/server";

const sentry = vi.hoisted(() => ({ captureException: vi.fn() }));
vi.mock("@sentry/nextjs", () => ({ captureException: sentry.captureException }));

const inserts = vi.hoisted(() => [] as Array<Record<string, unknown>>);
vi.mock("@supabase/supabase-js", () => ({
  createClient: () => ({
    from: () => ({
      insert: (row: Record<string, unknown>) => {
        inserts.push({ ...row, op: "insert" });
        return Object.assign(Promise.resolve({ error: null }), { abortSignal: async () => ({ error: null }) });
      },
      upsert: (row: Record<string, unknown>) => {
        inserts.push({ ...row, op: "upsert" });
        return Object.assign(Promise.resolve({ error: null }), { abortSignal: async () => ({ error: null }) });
      },
    }),
  }),
}));

import { POST as whopPost } from "../whop/route";

const SECRET = "whop-signature-route-test-secret";
const WHOP_URL = "http://localhost:3000/api/billing/webhook/whop";
const asNextRequest = (req: Request): NextRequest => req as unknown as NextRequest;

// A sale-shaped body, so the Whop connector's canHandleWebhook claims it when a signature header is present.
const SALE_PAYLOAD = JSON.stringify({
  type: "payment.succeeded",
  data: { id: "pay_whop_sig_0001", product_id: "prod_whop_sig_0001", customer_email: "buyer@example.test" },
});

function post(headers: Record<string, string>, body: string) {
  return whopPost(asNextRequest(new Request(WHOP_URL, { method: "POST", headers: { "content-type": "application/json", ...headers }, body })));
}

describe("Whop route signature handling: a bad or missing signature never books a sale", () => {
  beforeEach(() => {
    inserts.length = 0;
    sentry.captureException.mockClear();
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "info").mockImplementation(() => {});
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("VERCEL_ENV", "preview");
    vi.stubEnv("WHOP_SANDBOX_WEBHOOK_SECRET", SECRET);
    vi.stubEnv("SUPABASE_URL", "https://example.supabase.test");
    vi.stubEnv("SUPABASE_SECRET_KEY", "test-only-not-a-secret");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("a sale-shaped body with a wrong signature is refused 401 Unauthorized, writes nothing, and is not a Sentry fault", async () => {
    const ts = String(Math.floor(Date.now() / 1000));
    const res = await post(
      { "webhook-id": "msg_whop_sig_0001", "webhook-timestamp": ts, "webhook-signature": "v1,AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=" },
      SALE_PAYLOAD,
    );
    expect(res.status).toBe(401);
    expect(inserts).toHaveLength(0);
    expect(sentry.captureException).not.toHaveBeenCalled();
  });

  it("a sale-shaped body with no signature header is not claimed by Whop: 400 Bad Request, no row written", async () => {
    const res = await post({}, SALE_PAYLOAD);
    expect(res.status).toBe(400);
    expect(inserts).toHaveLength(0);
    expect(sentry.captureException).not.toHaveBeenCalled();
  });
});
