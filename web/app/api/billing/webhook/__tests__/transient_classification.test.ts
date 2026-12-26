// Error classification is typed, never by message text. A transient failure whose message happens to contain
// "validation failed" must stay retryable (500): a terminal reject is recorded and answered 200, so the provider stops retrying.
import { createHash } from "node:crypto";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { NextRequest } from "next/server";
import { WebhookValidationError } from "../../../../../../src/domain/webhook/webhook_errors";
import { DeliveryBlockedError } from "../../../../../../payments/src/delivery_errors";

vi.mock("../../../../../../payments/src/settings_registry.ts", () => ({
  GLOBAL: {
    paths: { sales_ledger: "/tmp/transient-classification-ledger/sales.jsonl" },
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
  "webhook-id": "msg_1",
  "webhook-timestamp": String(Math.floor(Date.now() / 1000)),
  "webhook-signature": "v1,AAAA",
};
const call = (POST: ReturnType<typeof createWebhookHandler>) =>
  POST(new Request("https://expanpress.com/api/billing/webhook", { method: "POST", body: "{}", headers }) as unknown as NextRequest);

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

/** The row that stands in for the event once the provider stops retrying. */
function expectTerminalRow(reason: string) {
  const payload_sha256 = createHash("sha256").update("{}").digest("hex");
  expect(auditStore.writes).toEqual([
    {
      table: "audit_log",
      row: {
        event: "WEBHOOK_TERMINAL_REJECT",
        details: { reason, payload_sha256 },
        idempotency_key: `WEBHOOK_TERMINAL_REJECT:unknown:${payload_sha256}`,
      },
    },
  ]);
}

describe("billing webhook: error classification is typed, not by message text", () => {
  it("a transient error whose message contains 'validation failed' is retryable (500), not a terminal reject", async () => {
    const res = await call(handlerThrowing(new Error("Webhook validation failed: supabase lookup timed out")));
    expect(res.status).toBe(500);
    expect(auditStore.writes).toEqual([]);
  });

  it("a plain error whose message contains 'No payment provider' is retryable (500), not a terminal reject", async () => {
    const res = await call(handlerThrowing(new Error("No payment provider configured (cache cold)")));
    expect(res.status).toBe(500);
    expect(auditStore.writes).toEqual([]);
  });

  it("a typed WebhookValidationError is a terminal reject: recorded, then 200", async () => {
    const res = await call(handlerThrowing(new WebhookValidationError("bad payload shape")));
    expect(res.status).toBe(200); // spec D4
    expectTerminalRow("WebhookValidationError");
  });

  it("a delivery blocked for a missing buyer email is a terminal reject: recorded, then 200", async () => {
    const res = await call(handlerThrowing(new DeliveryBlockedError("no_email", "s-1")));
    expect(res.status).toBe(200); // spec D4
    expectTerminalRow("DeliveryBlockedError");
  });

  it("a delivery blocked for a missing release file answers retryable 503 with Retry-After", async () => {
    const res = await call(handlerThrowing(new DeliveryBlockedError("no_release_file", "s-1")));
    expect(res.status).toBe(503);
    expect(res.headers.get("Retry-After")).toBe("30");
    expect(auditStore.writes).toEqual([{ table: "audit_log", row: { event: "WEBHOOK_503_RETRYING", details: { reason: "DeliveryBlockedError" } } }]);
  });
});
