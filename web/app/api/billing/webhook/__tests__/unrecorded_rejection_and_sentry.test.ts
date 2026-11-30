// Silent-failure contract for the billing webhook (audit 2026-11-29):
//  - a terminal 4xx is answered only once its audit row is written; if the row is not written, the answer is a 503 with
//    Retry-After so the provider redelivers (a 400 with no row is a silent loss);
//  - a refusal of a claimed delivery (a provider recognised the headers) reaches Sentry; unclaimed traffic does not.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { NextRequest } from "next/server";
import { WebhookValidationError } from "../../../../../../src/domain/webhook/webhook_errors";
import { OrderSchemaError } from "../../../../../../payments/src/ledger";

const sentry = vi.hoisted(() => ({ captureException: vi.fn() }));
vi.mock("@sentry/nextjs", () => sentry);

vi.mock("@supabase/supabase-js", () => ({
  createClient: () => ({
    from: () => ({
      insert: () => Object.assign(Promise.resolve({ error: null }), { abortSignal: () => Promise.resolve({ error: null }) }),
      upsert: () => Object.assign(Promise.resolve({ error: null }), { abortSignal: () => Promise.resolve({ error: null }) }),
    }),
  }),
}));
vi.mock("../../../../../../payments/src/settings_registry.ts", async (importOriginal) => ({
  ...(await importOriginal()),
  GLOBAL: {
    paths: { sales_ledger: "/tmp/unrecorded-rejection-ledger/sales.jsonl" },
    defaults: { currency: "USD" },
    project: { redis_key_prefix: "expan:" },
    limits: { redis_timeout_ms: 3000, webhook_max_body_bytes: 1_048_576 },
    payments: { webhook_tolerance_seconds: 300, webhook_lock_ttl_seconds: 300, http_timeout_ms: 5000, webhook_total_budget_ms: 3000, sync_http_timeout_ms: 30000, retry_after_seconds: 30 },
  },
  expandHome: (p: string) => p,
  isRegisteredPaymentProvider: (name: unknown) => typeof name === "string",
  isEnabledPaymentProvider: (name: unknown) => typeof name === "string",
  paymentProviderSetting: () => undefined,
  isMoneyPath: () => false,
}));

import { createWebhookHandler } from "../handler";

/** An adapter that claims the request and throws the given error from parsing. */
function handlerThrowing(err: Error) {
  const adapter = {
    providerName: "polar",
    canHandleWebhook: () => true,
    parseAndValidateWebhook: async () => {
      throw err;
    },
    createCheckout: undefined as never,
  };
  return createWebhookHandler(() => [adapter as never]);
}

const headers = {
  "webhook-id": "msg_1",
  "webhook-timestamp": String(Math.floor(Date.now() / 1000)),
  "webhook-signature": "v1,AAAA",
};
const call = (POST: ReturnType<typeof createWebhookHandler>) =>
  POST(new Request("https://expanpress.com/api/billing/webhook", { method: "POST", body: "{}", headers }) as unknown as NextRequest);

describe("billing webhook: an unrecorded rejection is never a silent 400", () => {
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    sentry.captureException.mockClear();
    errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    errorSpy.mockRestore();
  });

  it("a terminal 400 whose audit row cannot be written answers 503 with Retry-After, not 400", async () => {
    vi.stubEnv("SUPABASE_URL", "");
    vi.stubEnv("SUPABASE_SECRET_KEY", "");
    const res = await call(handlerThrowing(new WebhookValidationError("bad payload shape")));
    expect(res.status).toBe(503);
    expect(res.headers.get("Retry-After")).toBe("30");
    expect(errorSpy.mock.calls.some((c: unknown[]) => /SUPABASE_URL/.test(String(c[0])))).toBe(true);
    // The alert reports the status actually answered (503), not the 400 the rejection would have carried.
    expect(sentry.captureException).toHaveBeenCalledTimes(1);
    expect((sentry.captureException.mock.calls[0]![0] as Error).message).toBe("billing webhook 503: WebhookValidationError");
    expect(sentry.captureException.mock.calls[0]![1]).toMatchObject({ tags: { surface: "billing_webhook", status: "503" } });
  });

  // Ledger schema rejection (the OrderSchemaError branch) with no audit row: answered 503, and the alert carries 503.
  it("a schema rejection whose audit row cannot be written: 503 with Retry-After, alerted as 503", async () => {
    vi.stubEnv("SUPABASE_URL", "");
    vi.stubEnv("SUPABASE_SECRET_KEY", "");
    const res = await call(handlerThrowing(new OrderSchemaError("sub-cent total")));
    expect(res.status).toBe(503);
    expect(res.headers.get("Retry-After")).toBe("30");
    expect(sentry.captureException).toHaveBeenCalledTimes(1);
    expect((sentry.captureException.mock.calls[0]![0] as Error).message).toBe("billing webhook 503: OrderSchemaError");
  });

  // A server fault (plain Error, no httpStatus) is a 500 the provider retries, and it reaches Sentry.
  it("an internal server fault answers 500 and reaches Sentry with the 500 it answered", async () => {
    vi.stubEnv("SUPABASE_URL", "https://unit.test.supabase.co");
    vi.stubEnv("SUPABASE_SECRET_KEY", "unit-test-key");
    const res = await call(handlerThrowing(new Error("transient bug")));
    expect(res.status).toBe(500);
    expect(sentry.captureException).toHaveBeenCalledTimes(1);
    expect((sentry.captureException.mock.calls[0]![0] as Error).message).toBe("billing webhook 500: Error");
    expect(sentry.captureException.mock.calls[0]![1]).toMatchObject({ tags: { surface: "billing_webhook", status: "500" } });
  });

  it("the same rejection with the audit row written stays a terminal 400", async () => {
    vi.stubEnv("SUPABASE_URL", "https://unit.test.supabase.co");
    vi.stubEnv("SUPABASE_SECRET_KEY", "unit-test-key");
    const res = await call(handlerThrowing(new WebhookValidationError("bad payload shape")));
    expect(res.status).toBe(400);
  });

  it("a refusal of a claimed delivery (provider recognised the headers) reaches Sentry with its status", async () => {
    vi.stubEnv("SUPABASE_URL", "https://unit.test.supabase.co");
    vi.stubEnv("SUPABASE_SECRET_KEY", "unit-test-key");
    const err = Object.assign(new WebhookValidationError("Invalid Polar signature"), { httpStatus: 401 });
    const res = await call(handlerThrowing(err));
    expect(res.status).toBe(401);
    expect(sentry.captureException).toHaveBeenCalledTimes(1);
    const reported = sentry.captureException.mock.calls[0]![0] as Error;
    expect(reported.message).toBe("billing webhook 401: WebhookValidationError");
    expect(sentry.captureException.mock.calls[0]![1]).toMatchObject({ tags: { surface: "billing_webhook", status: "401" } });
  });

  it("unclaimed traffic (senderVerified false) is refused without a Sentry report", async () => {
    vi.stubEnv("SUPABASE_URL", "https://unit.test.supabase.co");
    vi.stubEnv("SUPABASE_SECRET_KEY", "unit-test-key");
    const err = Object.assign(new WebhookValidationError("no provider claimed these headers"), { httpStatus: 401, senderVerified: false });
    const res = await call(handlerThrowing(err));
    expect(res.status).toBe(401);
    expect(sentry.captureException).not.toHaveBeenCalled();
  });
});
