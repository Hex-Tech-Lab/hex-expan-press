import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { NextRequest } from "next/server";

// One refusal is one Sentry event (cubic P2, PR 170): a refusal the adapter already reported is recorded by the route's terminal
// reject without a second report; one it did not report is reported once by the route.
const reportMock = vi.hoisted(() => vi.fn());
vi.mock("../../../../../../payments/src/fault_reporter.ts", () => ({ reportPaymentFault: reportMock }));
vi.mock("@supabase/supabase-js", () => ({
  createClient: () => ({
    from: () => ({
      insert: () => ({ abortSignal: async () => ({ error: null }) }),
      upsert: () => ({ abortSignal: async () => ({ error: null }) }),
    }),
  }),
}));

import { createWebhookHandler } from "../handler";

const URL_ = "https://expanpress.com/api/billing/webhook";

function refusingAdapter(result: Record<string, unknown>) {
  return {
    providerName: "paddle",
    canHandleWebhook: () => true,
    parseAndValidateWebhook: async () => result,
    createCheckout: undefined as never,
  };
}

async function deliver(result: Record<string, unknown>) {
  const handler = createWebhookHandler(() => [refusingAdapter(result) as never], () => [], "paddle");
  return handler(new Request(URL_, { method: "POST", body: "{}" }) as unknown as NextRequest);
}

const terminalReports = () => reportMock.mock.calls.filter(([, ctx]) => (ctx as { area?: string }).area === "webhook.terminal_reject");

describe("billing webhook: one Sentry event per refusal", () => {
  beforeEach(() => {
    reportMock.mockClear();
    vi.stubEnv("SUPABASE_URL", "https://supabase.test");
    vi.stubEnv("SUPABASE_SECRET_KEY", "test-secret-key");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("records an adapter refusal the adapter already reported without reporting it again", async () => {
    const res = await deliver({ isValid: false, error: "Schema validation failed", httpStatus: 400, reported: true });
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({ recorded: true });
    expect(terminalReports()).toHaveLength(0);
    expect(reportMock).not.toHaveBeenCalled();
  });

  it("reports an unreported adapter refusal once, as the terminal reject", async () => {
    const res = await deliver({ isValid: false, error: "Schema validation failed", httpStatus: 400 });
    expect(res.status).toBe(200);
    expect(terminalReports()).toHaveLength(1);
    expect(reportMock).toHaveBeenCalledTimes(1);
  });

  it("does not report a 5xx refusal the adapter already reported a second time on the generic path", async () => {
    const res = await deliver({ isValid: false, error: "provider not configured", httpStatus: 500, reported: true });
    expect(res.status).toBe(500);
    expect(reportMock).not.toHaveBeenCalled();
  });
});
