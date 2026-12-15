// A genuine signed delivery for a switched-off rail (Polar, with the inline defaults) is refused with a terminal 400
// and recorded for manual review as WEBHOOK_PROVIDER_SWITCHED_OFF, which the admin queue shows. An unverified one is
// refused with the same 400 and writes nothing. Nothing reaches the ledger in either case.
import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import type { NextRequest } from "next/server";
import { POST as routePost } from "../[route]/route";
const billingPost = (req: Parameters<typeof routePost>[0]) => routePost(req, { params: Promise.resolve({ route: "polar" }) });
import { standardWebhookHeaders } from "./support/webhook_signer";
import { resetUnknownRouteReportsForTest } from "../unknown_route_dedupe";

const inserts = vi.hoisted(() => [] as Array<Record<string, unknown>>);
// The fault reporter sends to @sentry/node; this spy shows which faults reach Sentry.
const nodeSentry = vi.hoisted(() => ({ captureException: vi.fn() }));
vi.mock("@sentry/node", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@sentry/node")>()),
  captureException: nodeSentry.captureException,
}));
const insertFails = vi.hoisted(() => ({ on: false }));

// Capture audit_log inserts without a database. The route only reaches Supabase on the quarantine path.
vi.mock("@supabase/supabase-js", () => ({
  createClient: () => ({
    from: () => ({
      insert: (row: Record<string, unknown>) => {
        inserts.push({ ...row, op: "insert" });
        return { abortSignal: async () => ({ error: insertFails.on ? { message: "audit_log unavailable" } : null }) };
      },
      upsert: (row: Record<string, unknown>) => {
        inserts.push({ ...row, op: "upsert" });
        return { abortSignal: async () => ({ error: insertFails.on ? { message: "audit_log unavailable" } : null }) };
      },
    }),
  }),
}));

const asNextRequest = (req: Request): NextRequest => req as unknown as NextRequest;
const KEY = "switched-off-manual-review-test-key";
const URL_ = "http://localhost:3000/api/billing/webhook";

const PAYLOAD = JSON.stringify({
  type: "order.paid",
  data: { id: "ord_off_mr_0001", paid: true, total_amount: 900, currency: "usd", product_id: "polar_prod_off_0001", created_at: "2026-11-03T00:00:00.000Z", customer: { email: "buyer@example.com" } },
});

function post(headers: Record<string, string>, body: string) {
  return billingPost(asNextRequest(new Request(URL_, { method: "POST", headers: { "content-type": "application/json", ...headers }, body })));
}

describe("switched-off rail: signed delivery is recorded for manual review", () => {
  beforeEach(() => {
    inserts.length = 0;
    insertFails.on = false;
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("POLAR_WEBHOOK_SECRET", KEY);
    vi.stubEnv("SUPABASE_URL", "https://example.supabase.test");
    vi.stubEnv("SUPABASE_SECRET_KEY", "test-only-not-a-secret");
  });
  afterEach(() => vi.unstubAllEnvs());

  it("a genuine signed sale for the off rail: 400, one WEBHOOK_PROVIDER_SWITCHED_OFF row, no ledger", async () => {
    const res = await post(standardWebhookHeaders(KEY, "whid_off_mr_0001", PAYLOAD), PAYLOAD);
    expect(res.status).toBe(200); // verified terminal reject: recorded, then 2xx (spec D4)
    expect(await res.json()).toEqual({ ok: false, error: "Bad Request", recorded: true });
    expect(inserts).toHaveLength(1);
    expect(inserts[0]).toMatchObject({
      event: "WEBHOOK_PROVIDER_SWITCHED_OFF",
      details: { provider: "polar", reason: "provider_switched_off", sale_id: "ord_off_mr_0001" },
    });
    expect(String((inserts[0].details as { payload_sha256?: unknown }).payload_sha256)).toMatch(/^[0-9a-f]{64}$/);
  });

  it("the row is keyed by rail and payload hash, so a redelivery cannot duplicate it", async () => {
    await post(standardWebhookHeaders(KEY, "whid_off_mr_0007", PAYLOAD), PAYLOAD);
    expect(inserts[0]).toMatchObject({
      op: "upsert",
      idempotency_key: expect.stringMatching(/^WEBHOOK_PROVIDER_SWITCHED_OFF:polar:[0-9a-f]{64}$/),
    });
  });

  it("the audit row stores a hash of the body, never the raw body (buyer PII)", async () => {
    await post(standardWebhookHeaders(KEY, "whid_off_mr_0002", PAYLOAD), PAYLOAD);
    expect(JSON.stringify(inserts[0])).not.toContain("buyer@example.com");
  });

  // F1: a genuine delivery whose audit row cannot be written is the only trace of a real sale. Telling the
  // provider to stop (400) would lose it, so the answer is a retryable 503.
  it("a genuine delivery whose audit row FAILS to write: 503 with Retry-After, not a terminal 400", async () => {
    insertFails.on = true;
    const res = await post(standardWebhookHeaders(KEY, "whid_off_mr_0006", PAYLOAD), PAYLOAD);
    expect(res.status).toBe(503);
    expect(res.headers.get("Retry-After")).not.toBeNull();
    expect(await res.json()).toEqual({ ok: false, error: "Temporarily unavailable — retry" });
    expect(inserts).toHaveLength(1); // the write was attempted, and it is the write that failed
  });

  // Signed by the provider but malformed (the verifier answers 400): it is authenticated, so it is recorded, then refused.
  it("a correctly signed but malformed delivery for the off rail: recorded, then 400", async () => {
    const bad = JSON.stringify({ type: "order.paid", data: { id: "ord_off_mr_bad" } });
    const res = await post(standardWebhookHeaders(KEY, "whid_off_mr_0008", bad), bad);
    expect(res.status).toBe(200); // verified terminal reject: recorded, then 2xx (spec D4)
    expect(inserts).toHaveLength(1);
    expect(inserts[0]).toMatchObject({ event: "WEBHOOK_PROVIDER_SWITCHED_OFF" });
  });

  it("a badly signed delivery for the off rail: 400, and NO row (unverified traffic writes nothing)", async () => {
    const headers = { ...standardWebhookHeaders(KEY, "whid_off_mr_0003", PAYLOAD), "webhook-signature": "v1,AAAA" };
    const res = await post(headers, PAYLOAD);
    expect(res.status).toBe(400);
    expect(inserts).toHaveLength(0);
  });

  // cubic P2 (PR 175): the adapters only log their 401s, so the switched-off path must report the unverified reject itself,
  // once per process per rail and status, so public traffic cannot flood Sentry.
  it("a badly signed delivery for the off rail reaches Sentry once, and a repeat is deduped", async () => {
    resetUnknownRouteReportsForTest();
    nodeSentry.captureException.mockClear();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const headers = { ...standardWebhookHeaders(KEY, "whid_off_mr_0009", PAYLOAD), "webhook-signature": "v1,AAAA" };
      expect((await post(headers, PAYLOAD)).status).toBe(400);
      expect((await post(headers, PAYLOAD)).status).toBe(400);
      const unverified = nodeSentry.captureException.mock.calls.filter(
        ([, ctx]) => (ctx as { tags?: Record<string, string> } | undefined)?.tags?.path === "unverified_reject",
      );
      expect(unverified).toHaveLength(1);
      expect(unverified[0][1]).toMatchObject({ tags: { provider: "polar", status: "401" } });
      expect(String((unverified[0][0] as Error).message)).not.toContain("buyer@example.com");
      expect(inserts).toHaveLength(0);
    } finally {
      warn.mockRestore();
    }
  });

  it("a delivery with a stale timestamp for the off rail: 400, and NO row", async () => {
    const stale = String(Math.floor(Date.now() / 1000) - 3600);
    const res = await post(standardWebhookHeaders(KEY, "whid_off_mr_0004", PAYLOAD, stale), PAYLOAD);
    expect(res.status).toBe(400);
    expect(inserts).toHaveLength(0);
  });

  // The verifier answers 500 when POLAR_WEBHOOK_SECRET is missing: a server fault on a real delivery. It must be
  // retried (503), not turned into a terminal 400 that drops the sale record.
  it("with the Polar secret missing, a delivery for the off rail is 503 with Retry-After and writes nothing", async () => {
    vi.stubEnv("POLAR_WEBHOOK_SECRET", "");
    const res = await post(standardWebhookHeaders(KEY, "whid_off_mr_0005", PAYLOAD), PAYLOAD);
    expect(res.status).toBe(503);
    expect(res.headers.get("Retry-After")).not.toBeNull();
    expect(inserts).toHaveLength(0);
  });
});
