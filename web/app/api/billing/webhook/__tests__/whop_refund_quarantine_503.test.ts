// Whop route, verified terminal 4xx. Whop retries every non-2xx response (12 attempts over about 71 hours, and the endpoint
// is disabled after 10 or more failed deliveries in 72 hours), so a 4xx is redelivered, not final. The answer is therefore
// 200 once the WEBHOOK_TERMINAL_REJECT row is durably written, which keeps the row for manual review and stops redelivery.
// If that row cannot be written, the delivery is the only trace, so the answer is a retryable 503 with Retry-After.
// Unverified senders (401) are unchanged. Industry norm for webhook durability: 2xx = acknowledged, any other = redeliver.
import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import type { NextRequest } from "next/server";
import { Webhook } from "standardwebhooks";

const sentry = vi.hoisted(() => ({ captureException: vi.fn() }));
vi.mock("@sentry/nextjs", () => ({ captureException: sentry.captureException }));

const inserts = vi.hoisted(() => [] as Array<Record<string, unknown>>);
const writeFails = vi.hoisted(() => ({ on: false }));
vi.mock("@supabase/supabase-js", () => ({
  createClient: () => ({
    from: () => ({
      insert: (row: Record<string, unknown>) => {
        inserts.push({ ...row, op: "insert" });
        const error = writeFails.on ? { message: "audit_log unavailable" } : null;
        return Object.assign(Promise.resolve({ error }), { abortSignal: async () => ({ error }) });
      },
      upsert: (row: Record<string, unknown>) => {
        inserts.push({ ...row, op: "upsert" });
        const error = writeFails.on ? { message: "audit_log unavailable" } : null;
        return Object.assign(Promise.resolve({ error }), { abortSignal: async () => ({ error }) });
      },
    }),
  }),
}));

import { POST as whopPost } from "../whop/route";

const SECRET = "whop-refund-quarantine-503-test-secret";
const MSG_ID = "msg_whop_refund_quarantine_0001";
const WHOP_URL = "http://localhost:3000/api/billing/webhook/whop";
const asNextRequest = (req: Request): NextRequest => req as unknown as NextRequest;

const REFUND_PAYLOAD = JSON.stringify({
  type: "refund.created",
  data: { id: "ref_whop_quarantine_0001", payment_id: "pay_whop_quarantine_0001", amount: { amount: "10.26", currency: "usd" } },
});

// A signed payment.succeeded whose object is a sample, not a full Payment (the shape of Whop's test event). Verified, then malformed.
const SAMPLE_PAYLOAD = JSON.stringify({ type: "payment.succeeded", data: { id: "pay_sample_test_event_0001" } });

function signedHeaders(payload: string, msgId = MSG_ID): Record<string, string> {
  const ts = Math.floor(Date.now() / 1000);
  const sig = new Webhook(Buffer.from(SECRET, "utf8").toString("base64")).sign(msgId, new Date(ts * 1000), payload);
  return { "webhook-id": msgId, "webhook-timestamp": String(ts), "webhook-signature": sig };
}

function post(headers: Record<string, string>, body: string) {
  return whopPost(asNextRequest(new Request(WHOP_URL, { method: "POST", headers: { "content-type": "application/json", ...headers }, body })));
}

const rejectRows = () => inserts.filter((r) => (r.event as string) === "WEBHOOK_TERMINAL_REJECT");

describe("Whop route: a verified terminal 4xx is acknowledged 200 only once its quarantine row is written", () => {
  beforeEach(() => {
    inserts.length = 0;
    writeFails.on = false;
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

  it("refund, row written: answered 200 ok, one terminal-reject row kept for manual review, and a Sentry warning", async () => {
    const res = await post(signedHeaders(REFUND_PAYLOAD), REFUND_PAYLOAD);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, quarantined: true });
    expect(res.headers.get("Retry-After")).toBeNull();
    expect(rejectRows()).toHaveLength(1);
    expect(sentry.captureException).toHaveBeenCalledTimes(1);
    expect(sentry.captureException).toHaveBeenCalledWith(expect.any(Error), {
      tags: { surface: "billing_webhook", reason: "verified_reject_acknowledged" },
    });
  });

  it("refund, row write fails: answered 503 with Retry-After so Whop redelivers, never 200 or 422", async () => {
    writeFails.on = true;
    const res = await post(signedHeaders(REFUND_PAYLOAD), REFUND_PAYLOAD);
    expect(res.status).toBe(503);
    expect(res.headers.get("Retry-After")).toMatch(/^\d+$/);
    // Nothing fails silently: the lost quarantine write is reported to Sentry.
    expect(sentry.captureException).toHaveBeenCalledWith(expect.any(Error), {
      tags: { surface: "billing_webhook", reason: "quarantine_not_written" },
    });
  });

  it("malformed verified sample payload (400 path), row written: answered 200 ok with one row labelled by its reason", async () => {
    const res = await post(signedHeaders(SAMPLE_PAYLOAD, "msg_whop_sample_0001"), SAMPLE_PAYLOAD);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, quarantined: true });
    expect(rejectRows()).toHaveLength(1);
    const details = rejectRows()[0].details as { reason?: unknown; payload_sha256?: unknown };
    expect(typeof details.reason).toBe("string");
    expect(String(details.payload_sha256)).toMatch(/^[0-9a-f]{64}$/);
    // No sale is booked from a sample.
    expect(inserts.some((r) => r.event === "sale" || r.event === "SALE" || r.event_type === "sale" || r.event_type === "SALE")).toBe(false);
  });

  it("unverified delivery (bad signature): still 401 and writes no row", async () => {
    const headers = { ...signedHeaders(REFUND_PAYLOAD), "webhook-signature": "v1,AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=" };
    const res = await post(headers, REFUND_PAYLOAD);
    expect(res.status).toBe(401);
    expect(rejectRows()).toHaveLength(0);
  });
});
