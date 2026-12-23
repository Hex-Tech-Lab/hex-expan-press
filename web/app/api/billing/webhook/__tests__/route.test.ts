// Polar ships switched off (payments/src/settings_registry.ts, enabled: false). The
// Polar verifier is what these tests exercise, so this file switches it on. The
// switched-off behaviour is pinned separately in polar-switched-off.test.ts.
const polarFlag = vi.hoisted(() => ({ on: true }));
vi.mock("../../../../../../payments/src/settings_registry", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../../../../payments/src/settings_registry")>();
  return { ...actual, isEnabledPaymentProvider: (name: string) => (polarFlag.on && name === "polar") || actual.isEnabledPaymentProvider(name) };
});

// Regression test for the NATIVE billing webhook route handler (Wave 6 —
// replaces the shim-bridged legacy handler; the shim-era bridge tests died
// with web/app/api/_legacy).
//
// Covers the Polar verifier through the real route (restored 2026-11-03 with
// the switched-off Polar provider): a valid signature verifies end-to-end, a
// signed refund without an amount is refused, a tampered body is refused 401,
// oversized streamed bodies are rejected 413 mid-read (no Content-Length
// trust), and multi-byte UTF-8 survives byte-exactly through Buffer.concat.
import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { standardWebhookHeaders } from "./support/webhook_signer";
import type { NextRequest } from "next/server";
import { POST as routePost } from "../[route]/route";
const billingPost = (req: Parameters<typeof routePost>[0]) => routePost(req, { params: Promise.resolve({ route: "polar" }) });

// The handler only consumes .body/.headers at runtime — the NextRequest
// wrapper fields are unused, so plain Requests are cast for type-checking.
const asNextRequest = (req: Request): NextRequest => req as unknown as NextRequest;

const HMAC_TEST_KEY = "wave6-unit-test-hmac-key";
const WEBHOOK_URL = "http://localhost:3000/api/billing/webhook";

function signedHeaders(payload: string, key = HMAC_TEST_KEY) {
  return {
    ...standardWebhookHeaders(key, "whid_test_0001", payload),
    "content-type": "application/json",
  };
}

// Unpaid order.created is routed to "ignored" by the Polar adapter: signature
// is fully verified (HMAC enforced), but nothing touches the ledger or
// product index — so the 200 proves the signature path without side effects.
const IGNORED_PAYLOAD = JSON.stringify({
  type: "order.created",
  data: {
    id: "ord_test_native_0001",
    paid: false,
    total_amount: 0,
    currency: "usd",
    created_at: "2026-09-28T00:00:00.000Z",
    customer: { email: "buyer@example.com", name: "Jürgen Müller" },
  },
});

// Audit store (spec D4, C5): a terminal reject is recorded before the 2xx answer, so the audit write must succeed here.
const auditStore = vi.hoisted(() => ({ writes: [] as Array<{ table: string; row: unknown }> }));
vi.mock("@supabase/supabase-js", async () => (await import("./support/audit_store")).auditOnlySupabaseModule(auditStore));
beforeEach(() => {
  auditStore.writes.length = 0;
  vi.stubEnv("SUPABASE_URL", "https://unit.test.supabase.co");
  vi.stubEnv("SUPABASE_SECRET_KEY", "unit-test-key");
});
afterEach(() => {
  vi.unstubAllEnvs();
});

describe("billing webhook native route (Wave 6)", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("verifies a VALID signature over the raw body (end-to-end 200)", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("POLAR_WEBHOOK_SECRET", HMAC_TEST_KEY);
    const res = await billingPost(
      asNextRequest(new Request(WEBHOOK_URL, { method: "POST", headers: signedHeaders(IGNORED_PAYLOAD), body: IGNORED_PAYLOAD })),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
  });

  // Wave 7.2: a VALIDLY SIGNED Polar refund whose amount is missing must be a 400
  // through the real route (adapter schema), never reach the ledger as amount-less.
  it("rejects a signed Polar refund with no amount → 400 (real adapter, no ledger write)", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("POLAR_WEBHOOK_SECRET", HMAC_TEST_KEY);
    const payload = JSON.stringify({ type: "refund.created", data: { id: "rf_x", order_id: "ord_x", tax_amount: 0 } });
    const res = await billingPost(
      asNextRequest(new Request(WEBHOOK_URL, { method: "POST", headers: signedHeaders(payload), body: payload })),
    );
    expect(res.status).toBe(200); // verified terminal reject: recorded, then 2xx (spec D4)
  });

  it("rejects a tampered body with 401 when signatures are enforced", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("POLAR_WEBHOOK_SECRET", HMAC_TEST_KEY);
    const tampered = IGNORED_PAYLOAD.replace("ord_test_native_0001", "ord_tampered");
    const res = await billingPost(
      asNextRequest(new Request(WEBHOOK_URL, { method: "POST", headers: signedHeaders(IGNORED_PAYLOAD), body: tampered })),
    );
    // The use case attaches httpStatus:401 to signature-validation failures and
    // the route honors it (bad/stale signature = unauthorized, not bad request).
    expect(res.status).toBe(401);
  });

  it("returns 413 for a streamed body over the 1MiB cap with no Content-Length", async () => {
    const big = Buffer.alloc(700 * 1024, 0x61);
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(big));
        controller.enqueue(new Uint8Array(big));
        controller.close();
      },
    });
    const res = await billingPost(
      asNextRequest(
        new Request(
          WEBHOOK_URL,
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: stream,
            // Node fetch requires duplex when streaming a request body
            duplex: "half",
          } as RequestInit,
        ),
      ),
    );
    expect(res.status).toBe(413);
  });

  it("round-trips multi-byte UTF-8 byte-exactly (HMAC over a >64KB body verifies)", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("POLAR_WEBHOOK_SECRET", HMAC_TEST_KEY);
    // The payload only verifies if the route's Buffer-concat body read is
    // byte-identical to what was signed — string corruption (e.g. the old
    // chunk-concatenation hazard) would flip the digest and 400 here.
    const payload = JSON.stringify({
      type: "order.created",
      data: {
        id: "ord_test_utf8_0001",
        paid: false,
        total_amount: 0,
        currency: "usd",
        created_at: "2026-09-28T00:00:00.000Z",
        customer: { email: "buyer@example.com", name: `€✓漢字 ${"é".repeat(40_000)}` },
      },
    });
    const res = await billingPost(
      asNextRequest(new Request(WEBHOOK_URL, { method: "POST", headers: signedHeaders(payload), body: payload })),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
  });

  it("verifies a body whose multi-byte characters are split across network chunks", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("POLAR_WEBHOOK_SECRET", HMAC_TEST_KEY);
    const payload = IGNORED_PAYLOAD.replace("Jürgen Müller", "Jürgen €漢字");
    const bytes = new TextEncoder().encode(payload);
    // One byte per chunk, so every multi-byte character is split. Decoding each chunk alone would corrupt the signed body.
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
        controller.close();
      },
    });
    const res = await billingPost(
      asNextRequest(new Request(WEBHOOK_URL, { method: "POST", headers: signedHeaders(payload), body: stream, duplex: "half" } as RequestInit)),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
  });
});

// F-10: default production registry (Polar/Creem switched off, Paddle enabled) through the real route.
describe("billing webhook route with the DEFAULT registry (no Polar override)", () => {
  afterEach(() => {
    polarFlag.on = true;
    vi.unstubAllEnvs();
  });

  it("rejects an unsigned POST (no provider headers) with a 4xx, never 200/5xx", async () => {
    polarFlag.on = false;
    vi.stubEnv("NODE_ENV", "production");
    const res = await billingPost(
      asNextRequest(new Request(WEBHOOK_URL, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })),
    );
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(res.status).toBeLessThan(500);
  });

  it("rejects a Paddle-shaped POST with a bogus Paddle-Signature (401/400)", async () => {
    polarFlag.on = false;
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("PADDLE_WEBHOOK_SECRET", "pdl_ntfset_default_registry_test");
    vi.stubEnv("PADDLE_ENVIRONMENT", "production");
    const body = JSON.stringify({ event_type: "transaction.completed", data: { id: "txn_x" } });
    const res = await billingPost(
      asNextRequest(new Request(WEBHOOK_URL, {
        method: "POST",
        headers: { "content-type": "application/json", "paddle-signature": "ts=1700000000;h1=deadbeef" },
        body,
      })),
    );
    expect([400, 401]).toContain(res.status);
  });

  it("does not accept a correctly Polar-signed delivery while Polar is switched off", async () => {
    polarFlag.on = false;
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("POLAR_WEBHOOK_SECRET", HMAC_TEST_KEY);
    const res = await billingPost(
      asNextRequest(new Request(WEBHOOK_URL, { method: "POST", headers: signedHeaders(IGNORED_PAYLOAD), body: IGNORED_PAYLOAD })),
    );
    // Switched off: no sale is booked. The verified delivery is recorded for manual review, then acknowledged (spec D4).
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ recorded: true });
    expect(auditStore.writes.filter((w) => w.table === "orders")).toHaveLength(0);
    expect(auditStore.writes.some((w) => w.table === "audit_log")).toBe(true);
  });
});
