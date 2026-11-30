// D6 (hostile audit 2026-10-04) + compiled remediation sweep: a VALID provider signature carrying a payload
// the ledger contract rejects (sub-cent amount) passes signature validation, fails the Zod gate with a
// TERMINAL 400 (a 500 would make the provider retry forever), writes nothing, and quarantines the event.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createHmac, timingSafeEqual } from "node:crypto";
import { existsSync, rmSync } from "node:fs";
import type { NextRequest } from "next/server";

const db = vi.hoisted(() => ({ upserts: [] as unknown[], audits: [] as unknown[], terminalRejects: [] as { event?: string; details?: Record<string, unknown> }[] }));
const ledgerDir = vi.hoisted(() => `/tmp/d6-ledger-${Date.now()}-${crypto.randomUUID()}`);

const sentry = vi.hoisted(() => ({ captureException: vi.fn() }));
vi.mock("@sentry/nextjs", () => sentry);

vi.mock("@supabase/supabase-js", () => ({
  createClient: () => ({
    from: (table: string) => {
      const makeUpdate = () => ({
        eq: () => makeUpdate(),
        lte: () => makeUpdate(),
        select: async () => ({ data: [] as unknown[], error: null }),
      });
      return {
        // Only the orders ledger write is counted here; sale_contacts is a separate table (ADR-0067).
        upsert: async (row: unknown) => { if (table === "orders") db.upserts.push(row); return { error: null }; },
        update: () => makeUpdate(),
        insert: (row: unknown) => {
          const r = row as { event?: string; details?: Record<string, unknown> };
          if (table === "orders") db.upserts.push(row);
          if (table === "audit_log" && r.event === "WEBHOOK_TERMINAL_REJECT") db.terminalRejects.push(r);
          db.audits.push({ table, row });
          const insertResult = Promise.resolve({ error: null });
          return Object.assign(insertResult, { abortSignal: () => insertResult });
        },
        select: () => ({ eq: function eq() { return { eq, in: eq, abortSignal() { return this; }, maybeSingle: async () => ({ data: null, error: null }) }; } }),
      };
    },
  }),
}));
vi.mock("../../../../../../src/infrastructure/redis/redis.client.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../../../../src/infrastructure/redis/redis.client.ts")>()),
  expanRedis: { setnx: async () => 1, incr: async () => 1, compareAndDel: async () => 1, del: async () => 1 },
}));
vi.mock("../../../../../../payments/src/webhook_core.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../../../../payments/src/webhook_core.ts")>()),
  resolveProductByAlias: (alias: string) =>
    alias === "p1" ? Promise.resolve({ productId: "p1", creatorHandle: "c1", currency: "USD", checkoutMode: "live" }) : Promise.resolve(null),
}));
vi.mock("../../../../../../payments/src/terms.ts", () => ({
  effectiveCreatorSplitPct: () => 50,
  effectiveCreatorSplitPctAsync: () => Promise.resolve(50),
}));
// Delivery is stubbed: this file asserts ledger recording and the webhook status, not mail or Dub.
vi.mock("../../../../../../payments/src/delivery.ts", () => ({ deliverSaleForWebhook: async () => undefined, saleDeliveryConfirmed: async () => false, setDeliveryFailureReporter: () => undefined }));
vi.mock("../../../../../../payments/src/settings_registry.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../../../../payments/src/settings_registry")>();
  return {
    ...actual,
    GLOBAL: {
      ...actual.GLOBAL,
      paths: { ...actual.GLOBAL.paths, sales_ledger: `${ledgerDir}/sales.jsonl` },
    },
    isRegisteredPaymentProvider: (name: unknown) => typeof name === "string",
    isEnabledPaymentProvider: (name: unknown) => typeof name === "string",
    isMoneyPath: () => false,
  };
});

import { createWebhookHandler } from "../handler";

const SECRET = "d6-test-secret";
const sign = (body: string) => createHmac("sha256", SECRET).update(body, "utf8").digest("hex");

/** Fixture provider: really verifies an HMAC over the raw body, then maps it to a sale event. */
const signedFixtureAdapter = {
  providerName: "polar",
  canHandleWebhook: (h: Record<string, unknown>) => Boolean(h["x-fixture-signature"]),
  parseAndValidateWebhook: async (h: Record<string, unknown>, body: string) => {
    const got = Buffer.from(String(h["x-fixture-signature"] ?? ""), "hex");
    const want = Buffer.from(sign(body), "hex");
    if (got.length !== want.length || !timingSafeEqual(got, want)) return { isValid: false, error: "bad signature", httpStatus: 401 };
    const p = JSON.parse(body) as { id: string; totalCents: number };
    return {
      isValid: true,
      event: { eventType: "sale_completed", providerName: "polar", saleId: p.id, productId: "p1", totalCents: p.totalCents, currency: "USD", buyerEmailHash: "a".repeat(64), buyerEmail: "buyer@example.com", occurredAt: "2026-10-04T00:00:00.000Z", providerMode: "live", rawPayload: null },
    };
  },
};
const POST = createWebhookHandler(() => [signedFixtureAdapter as never]);

const call = (body: string, signature: string) =>
  POST(new Request("https://expanpress.com/api/billing/webhook", { method: "POST", body, headers: { "x-fixture-signature": signature } }) as unknown as NextRequest);

describe("billing webhook: valid signature + malformed ledger payload", () => {
  beforeEach(() => {
    db.upserts = []; db.audits = []; db.terminalRejects = [];
    sentry.captureException.mockClear();
    vi.stubEnv("SUPABASE_URL", "https://unit.test.supabase.co");
    vi.stubEnv("SUPABASE_SECRET_KEY", "unit-test-key");
  });
  afterEach(() => { vi.unstubAllEnvs(); rmSync(ledgerDir, { recursive: true, force: true }); });

  it("control: a valid signed cent-exact sale is recorded (200, one upsert)", async () => {
    const body = JSON.stringify({ id: "sale_ok", totalCents: 3900 });
    const res = await call(body, sign(body));
    expect(res.status).toBe(200);
    expect(db.upserts).toHaveLength(1);
  });

  it("valid signature, sub-cent total (39.005) → 400 terminal + quarantined, zero upserts, local ledger untouched", async () => {
    const body = JSON.stringify({ id: "sale_subcent", totalCents: 3900.5 });
    const res = await call(body, sign(body));
    expect(res.status).toBe(400); // terminal: the signature passed, the Zod gate rejected — a 500 would retry forever
    expect(db.upserts).toHaveLength(0);
    expect(existsSync(`${ledgerDir}/sales.jsonl`)).toBe(false);
    expect(db.terminalRejects).toHaveLength(1);
    expect(db.terminalRejects[0]).toMatchObject({ event: "WEBHOOK_TERMINAL_REJECT", details: { reason: "OrderSchemaError" } });
    expect(db.terminalRejects[0]?.details?.payload_sha256).toMatch(/^[0-9a-f]{64}$/);
    // A rejected real sale must alert (project rule: failures reach Sentry). Error name only, no buyer data.
    expect(sentry.captureException).toHaveBeenCalledTimes(1);
    expect(sentry.captureException.mock.calls[0]![0]).toBeInstanceOf(Error);
    expect((sentry.captureException.mock.calls[0]![0] as Error).message).toBe("billing webhook 400: OrderSchemaError");
    expect(sentry.captureException.mock.calls[0]![1]).toMatchObject({ tags: { surface: "billing_webhook", status: "400" } });
  });

  it("tampered signature on the same payload → 401 before any ledger work, NO quarantine row", async () => {
    const body = JSON.stringify({ id: "sale_subcent", totalCents: 3900.5 });
    const res = await call(body, sign(body + "x"));
    expect(res.status).toBe(401);
    expect(db.upserts).toHaveLength(0);
    // Unauthenticated traffic must not force service-role audit_log writes.
    expect(db.terminalRejects).toHaveLength(0);
  });

  it("post-auth event-shape rejection (verified sender, 400) → quarantined", async () => {
    const shapeRejectAdapter = {
      providerName: "polar",
      canHandleWebhook: (h: Record<string, unknown>) => Boolean(h["x-fixture-signature"]),
      parseAndValidateWebhook: async (h: Record<string, unknown>, body: string) => {
        const got = Buffer.from(String(h["x-fixture-signature"] ?? ""), "hex");
        const want = Buffer.from(sign(body), "hex");
        if (got.length !== want.length || !timingSafeEqual(got, want)) return { isValid: false, error: "bad signature", httpStatus: 401 };
        // Signature VERIFIED, then the event shape is rejected — post-auth 400.
        return { isValid: false, error: "event shape rejected after authentication", httpStatus: 400 };
      },
    };
    const POSTShape = createWebhookHandler(() => [shapeRejectAdapter as never]);
    const body = JSON.stringify({ id: "sale_shape", totalCents: 3900 });
    const res = await POSTShape(new Request("https://expanpress.com/api/billing/webhook", { method: "POST", body, headers: { "x-fixture-signature": sign(body) } }) as unknown as NextRequest);
    expect(res.status).toBe(400);
    expect(db.terminalRejects).toHaveLength(1);
    expect(db.terminalRejects[0]).toMatchObject({ event: "WEBHOOK_TERMINAL_REJECT", details: { reason: "WebhookValidationError" } });
    expect(db.terminalRejects[0]?.details?.payload_sha256).toMatch(/^[0-9a-f]{64}$/);
  });
});
