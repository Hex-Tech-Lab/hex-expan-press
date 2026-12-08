// Whop route, verified terminal reject: the WEBHOOK_TERMINAL_REJECT audit row is keyed on the sha256 of the raw bytes.
// A provider redelivery of identical bytes (after a timed-out write) must upsert the same row, not insert a second one.
// Different bytes must get different keys. The reason belongs in the row details, not in the key.
import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { createHash } from "node:crypto";
import type { NextRequest } from "next/server";
import { Webhook } from "standardwebhooks";

const sentry = vi.hoisted(() => ({ captureException: vi.fn() }));
vi.mock("@sentry/nextjs", () => ({ captureException: sentry.captureException }));

const upserts = vi.hoisted(() => [] as Array<{ row: Record<string, unknown>; options: Record<string, unknown> }>);
vi.mock("@supabase/supabase-js", () => ({
  createClient: () => ({
    from: () => ({
      insert: () => Object.assign(Promise.resolve({ error: null }), { abortSignal: async () => ({ error: null }) }),
      upsert: (row: Record<string, unknown>, options: Record<string, unknown>) => {
        upserts.push({ row, options });
        return Object.assign(Promise.resolve({ error: null }), { abortSignal: async () => ({ error: null }) });
      },
    }),
  }),
}));

import { POST as whopPost } from "../whop/route";

const SECRET = "whop-terminal-reject-idempotency-test-secret";
const WHOP_URL = "http://localhost:3000/api/billing/webhook/whop";
const asNextRequest = (req: Request): NextRequest => req as unknown as NextRequest;

// Signed payment.succeeded whose object is a sample, not a full Payment: verified, then malformed
// (the route answers 200 once the audit row is written).
const SAMPLE_PAYLOAD = JSON.stringify({ type: "payment.succeeded", data: { id: "pay_sample_terminal_key_0001" } });
const OTHER_SAMPLE_PAYLOAD = JSON.stringify({ type: "payment.succeeded", data: { id: "pay_sample_terminal_key_0002" } });

const KEY_PATTERN = /^WEBHOOK_TERMINAL_REJECT:[0-9a-f]{64}$/;

function signedHeaders(payload: string, msgId: string): Record<string, string> {
  const ts = Math.floor(Date.now() / 1000);
  const sig = new Webhook(Buffer.from(SECRET, "utf8").toString("base64")).sign(msgId, new Date(ts * 1000), payload);
  return { "webhook-id": msgId, "webhook-timestamp": String(ts), "webhook-signature": sig };
}

function post(payload: string, msgId: string) {
  return whopPost(
    asNextRequest(
      new Request(WHOP_URL, {
        method: "POST",
        headers: { "content-type": "application/json", ...signedHeaders(payload, msgId) },
        body: payload,
      }),
    ),
  );
}

const rejectUpserts = () => upserts.filter((u) => (u.row.event as string) === "WEBHOOK_TERMINAL_REJECT");

describe("Whop route: terminal-reject audit row is keyed on the raw-byte sha256", () => {
  beforeEach(() => {
    upserts.length = 0;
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

  it("a redelivery of identical bytes writes the same keyed row twice (upsert, ignoreDuplicates), with the sha256 key", async () => {
    const first = await post(SAMPLE_PAYLOAD, "msg_terminal_key_0001");
    const redelivery = await post(SAMPLE_PAYLOAD, "msg_terminal_key_0002");
    expect(first.status).toBe(200);
    expect(redelivery.status).toBe(200);

    const rows = rejectUpserts();
    expect(rows).toHaveLength(2);
    const expectedKey = `WEBHOOK_TERMINAL_REJECT:${createHash("sha256").update(Buffer.from(SAMPLE_PAYLOAD, "utf8")).digest("hex")}`;
    expect(rows[0].row.idempotency_key).toBe(expectedKey);
    expect(rows[1].row.idempotency_key).toBe(expectedKey);
    expect(rows[0].row.idempotency_key).toMatch(KEY_PATTERN);
    for (const r of rows) {
      expect(r.options).toMatchObject({ onConflict: "idempotency_key", ignoreDuplicates: true });
    }
  });

  it("different bytes get different keys, and the reason stays in the row details", async () => {
    const a = await post(SAMPLE_PAYLOAD, "msg_terminal_key_0003");
    const b = await post(OTHER_SAMPLE_PAYLOAD, "msg_terminal_key_0004");
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);

    const rows = rejectUpserts();
    expect(rows).toHaveLength(2);
    expect(rows[0].row.idempotency_key).not.toBe(rows[1].row.idempotency_key);
    expect(rows[0].row.idempotency_key).toMatch(KEY_PATTERN);
    expect(rows[1].row.idempotency_key).toMatch(KEY_PATTERN);
    expect(String(rows[0].row.idempotency_key)).not.toMatch(/Error|Schema|Validation/);
    expect(rows[0].row.details).toMatchObject({ reason: expect.any(String) });
  });
});
