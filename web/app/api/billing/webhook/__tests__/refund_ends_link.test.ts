import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { NextRequest } from "next/server";

// A verified refund ends the download link before the notice is acknowledged. If it cannot be ended, the provider must retry.
const revokeDownloadLinks = vi.hoisted(() => vi.fn());
vi.mock("../../../../../../payments/src/link_revocation.ts", () => ({ revokeDownloadLinks }));
vi.mock("../../../../../../payments/src/fault_reporter.ts", () => ({ reportPaymentFault: vi.fn() }));
const audit = vi.hoisted(() => ({ rows: 0, last: undefined as { details: Record<string, unknown> } | undefined }));
vi.mock("@supabase/supabase-js", () => ({
  createClient: () => ({
    from: () => ({
      insert: () => ({ abortSignal: async () => ({ error: null }) }),
      upsert: (row: { details: Record<string, unknown> }) => ({ abortSignal: async () => ((audit.rows += 1), (audit.last = row), { error: null }) }),
    }),
  }),
}));

import { createWebhookHandler } from "../handler";

const refusal = (over: Record<string, unknown> = {}) => ({
  isValid: false, error: "refund.created recorded for manual review", httpStatus: 422, reported: true, refund: { saleId: "pay_1", refunded: { amount: 9, currency: "usd" } }, ...over,
});
const rail = (result: unknown, claims = true) => ({ providerName: "whop", canHandleWebhook: () => claims, parseAndValidateWebhook: async () => result }) as never;
const post = (on: never[], off: never[] = [], body = "{}") =>
  createWebhookHandler(() => on, () => off, "whop")(new Request("https://expanpress.com/api/billing/webhook/whop", { method: "POST", body }) as unknown as NextRequest);

describe("billing webhook: a verified refund ends the download link", () => {
  beforeEach(() => {
    audit.rows = 0;
    revokeDownloadLinks.mockReset().mockResolvedValue("revoked");
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.stubEnv("SUPABASE_URL", "https://supabase.test");
    vi.stubEnv("SUPABASE_SECRET_KEY", "test-secret-key");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it.each([["the live rail", () => post([rail(refusal())])], ["a switched-off rail", () => post([], [rail(refusal())])]])("on %s, then records the notice", async (_name, send) => {
    const res = await send();
    expect(res.status).toBe(200);
    expect(revokeDownloadLinks).toHaveBeenCalledWith({ providerName: "whop", saleId: "pay_1", refunded: { amount: 9, currency: "usd" } }, expect.any(AbortSignal));
    expect(audit.rows).toBe(1);
  });

  it.each([["the live rail", () => post([rail(refusal())])], ["a switched-off rail", () => post([], [rail(refusal())])]])("on %s, answers 503 and records nothing when the link cannot be ended", async (_name, send) => {
    revokeDownloadLinks.mockRejectedValue(new Error("down"));
    const res = await send();
    expect(res.status).toBe(503);
    expect(res.headers.get("retry-after")).toBeTruthy();
    expect(audit.rows).toBe(0);
  });

  it("leaves links alone for an unsettled refund and for an unverified sender", async () => {
    expect((await post([rail(refusal({ refund: undefined }))])).status).toBe(200);
    expect((await post([rail(refusal({ httpStatus: 401 }))])).status).toBe(401);
    expect(revokeDownloadLinks).not.toHaveBeenCalled();
  });

  it.each([
    ["the dated Whop shape", { type: "refund.created", data: { id: "rf_1", payment_id: "pay_1" } }, { sale_id: "pay_1", refund_id: "rf_1" }],
    ["the older Whop shape", { type: "refund.updated", data: { id: "rf_1", payment: { id: "pay_1" } } }, { sale_id: "pay_1", refund_id: "rf_1" }],
    ["a Paddle adjustment", { event_type: "adjustment.created", data: { id: "adj_1", transaction_id: "txn_1" } }, { sale_id: "txn_1", refund_id: "adj_1" }],
    ["a refund that names no payment", { type: "refund.created", data: { id: "rf_1", payment: null } }, { sale_id: undefined, refund_id: "rf_1" }],
    ["a refund with several references", { type: "refund.created", data: { id: "rf_1", transaction_id: "txn_1", payment_id: "pay_1", payment: { id: "pay_2" } } }, { sale_id: "txn_1", refund_id: "rf_1" }],
    ["a payment", { type: "payment.succeeded", data: { id: "pay_1" } }, { sale_id: "pay_1" }],
  ])("the audit row names the payment, and the refund beside it: %s", async (_name, body, expected) => {
    await post([rail(refusal())], [], JSON.stringify(body));
    const { sale_id, refund_id } = audit.last?.details ?? {};
    expect({ sale_id, refund_id }).toEqual({ refund_id: undefined, ...expected });
    // What PostgREST stores: supabase-js sends the row through JSON.stringify, so an undefined id is dropped, not written as null.
    const stored = JSON.parse(JSON.stringify(audit.last?.details ?? {})) as Record<string, unknown>;
    const want = expected as { sale_id?: string; refund_id?: string };
    expect(Object.hasOwn(stored, "sale_id")).toBe(want.sale_id !== undefined);
    expect(stored.refund_id).toBe(want.refund_id);
  });
});
