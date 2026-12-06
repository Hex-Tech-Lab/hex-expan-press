// A server-side fault on the billing webhook path is logged AND sent to Sentry (nothing on this path fails silently).
// A client fault (400) is answered and quarantined, and is not sent to Sentry.
import { describe, it, expect, vi, beforeEach } from "vitest";
import type { NextRequest } from "next/server";
import { WebhookValidationError } from "../../../../../../src/domain/webhook/webhook_errors";

const sentry = vi.hoisted(() => ({ captureException: vi.fn() }));
vi.mock("@sentry/nextjs", () => ({ captureException: sentry.captureException }));

vi.mock("@supabase/supabase-js", () => ({
  createClient: () => ({
    from: () => ({
      insert: () => Object.assign(Promise.resolve({ error: null }), { abortSignal: () => Promise.resolve({ error: null }) }),
      upsert: () => Object.assign(Promise.resolve({ error: null }), { abortSignal: () => Promise.resolve({ error: null }) }),
    }),
  }),
}));
vi.mock("../../../../../../payments/src/settings_registry.ts", () => ({
  GLOBAL: {
    paths: { sales_ledger: "/tmp/fault-capture-ledger/sales.jsonl" },
    defaults: { currency: "USD" },
    payments: { webhook_tolerance_seconds: 300, webhook_lock_ttl_seconds: 300, http_timeout_ms: 5000, webhook_total_budget_ms: 3000, sync_http_timeout_ms: 30000, retry_after_seconds: 30 },
  },
  expandHome: (p: string) => p,
  isRegisteredPaymentProvider: (name: unknown) => typeof name === "string",
  isEnabledPaymentProvider: (name: unknown) => typeof name === "string",
  paymentProviderSetting: () => undefined,
  isMoneyPath: () => false,
}));

import { createWebhookHandler } from "../handler";

/** An adapter that claims the request and fails inside parsing with the given error. */
function handlerThrowing(err: Error) {
  const adapter = {
    providerName: "paddle",
    canHandleWebhook: () => true,
    parseAndValidateWebhook: async () => {
      throw err;
    },
    createCheckout: undefined as never,
  };
  return createWebhookHandler(() => [adapter as never]);
}

const headers = {
  "webhook-id": "msg_fault_1",
  "webhook-timestamp": String(Math.floor(Date.now() / 1000)),
  "webhook-signature": "v1,AAAA",
};
const call = (POST: ReturnType<typeof createWebhookHandler>) =>
  POST(new Request("https://expanpress.com/api/billing/webhook", { method: "POST", body: "{}", headers }) as unknown as NextRequest);

describe("billing webhook: server faults reach Sentry", () => {
  beforeEach(() => {
    sentry.captureException.mockClear();
    vi.spyOn(console, "error").mockImplementation(() => {});
    // Supabase configured, so the quarantine audit can write. Without it, a missing audit is itself a fault (sent to Sentry).
    vi.stubEnv("SUPABASE_URL", "https://example.supabase.test");
    vi.stubEnv("SUPABASE_SECRET_KEY", "test-only-not-a-secret");
  });

  it("a transient 500 is captured to Sentry with the path tag and the response reason", async () => {
    const res = await call(handlerThrowing(new Error("supabase lookup timed out")));
    expect(res.status).toBe(500);
    expect(sentry.captureException).toHaveBeenCalledTimes(1);
    expect(sentry.captureException).toHaveBeenCalledWith(
      expect.any(Error),
      { tags: { surface: "billing_webhook", reason: "response_500" } },
    );
  });

  it("a client fault (validation 400) is answered and quarantined, and is NOT sent to Sentry", async () => {
    const res = await call(handlerThrowing(new WebhookValidationError("Schema validation failed: bad body", 400)));
    expect(res.status).toBe(400);
    expect(sentry.captureException).not.toHaveBeenCalled();
  });
});

/** A handler on the shared route where no adapter claims the delivery (the route the Whop refunds reach by mistake). */
function handlerUnclaimed() {
  const adapter = {
    providerName: "whop",
    canHandleWebhook: () => false,
    parseAndValidateWebhook: async () => {
      throw new Error("not reached: an unclaimed delivery is never parsed");
    },
    createCheckout: undefined as never,
  };
  return createWebhookHandler(() => [adapter as never]);
}

const callWithBody = (POST: ReturnType<typeof createWebhookHandler>, body: string) =>
  POST(new Request("https://expanpress.com/api/billing/webhook", { method: "POST", body, headers }) as unknown as NextRequest);

describe("billing webhook: an unclaimed delivery is a client fault, never a server fault", () => {
  beforeEach(() => {
    sentry.captureException.mockClear();
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.stubEnv("SUPABASE_URL", "https://example.supabase.test");
    vi.stubEnv("SUPABASE_SECRET_KEY", "test-only-not-a-secret");
  });

  // Decided in the 2026-12-06 review: the generic handler does not inspect an unauthenticated body. Unclaimed traffic,
  // refund-shaped or not, is answered 400 and not sent to Sentry. Hits on the retired shared route are reported by that
  // route itself (route.ts, reason shared_route_retired).
  it("an unclaimed refund-shaped body is answered 400 and NOT sent to Sentry", async () => {
    const res = await callWithBody(handlerUnclaimed(), JSON.stringify({ type: "refund.created", data: {} }));
    expect(res.status).toBe(400);
    expect(sentry.captureException).not.toHaveBeenCalled();
  });

  it("an unclaimed sale notice is answered 400 and NOT sent to Sentry (a client fault, not a money event)", async () => {
    const res = await callWithBody(handlerUnclaimed(), JSON.stringify({ type: "payment.succeeded", data: {} }));
    expect(res.status).toBe(400);
    expect(sentry.captureException).not.toHaveBeenCalled();
  });
});
