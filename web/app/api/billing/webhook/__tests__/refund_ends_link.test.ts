import { fileURLToPath } from "node:url";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { NextRequest } from "next/server";

// A verified refund ends the download link before the notice is acknowledged. If it cannot be ended, the provider must retry.
const revokeDownloadLinks = vi.hoisted(() => vi.fn());
vi.mock("../../../../../../payments/src/link_revocation.ts", () => ({ revokeDownloadLinks }));
vi.mock("../../../../../../payments/src/fault_reporter.ts", () => ({ reportPaymentFault: vi.fn() }));
const audit = vi.hoisted(() => ({ rows: 0, down: false, last: undefined as { details: Record<string, unknown> } | undefined }));
vi.mock("@supabase/supabase-js", () => ({
  createClient: () => ({
    from: () => ({
      insert: (row: { details: Record<string, unknown> }) => ({ abortSignal: async () => ((audit.last = row), { error: null }) }),
      upsert: (row: { details: Record<string, unknown> }) => ({
        abortSignal: async () => (audit.down ? { error: { message: "down" } } : ((audit.rows += 1), (audit.last = row), { error: null })),
      }),
    }),
  }),
}));

import { reportPaymentFault } from "../../../../../../payments/src/fault_reporter";
import { DEFAULT_PAYMENT_PROVIDERS } from "../../../../../../payments/src/settings_registry";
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
    audit.down = false;
    audit.last = undefined;
    revokeDownloadLinks.mockReset().mockResolvedValue("revoked");
    vi.mocked(reportPaymentFault).mockReset();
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

  it.each(["partial_refund", "revoked", "no_active_link", "amount_unverified", "ambiguous_sale"])("tells a person about a refund of a part, and leaves the other results to where they are decided: %s", async (result) => {
    revokeDownloadLinks.mockResolvedValue(result);
    expect((await post([rail(refusal())])).status).toBe(200);
    const told = vi.mocked(reportPaymentFault).mock.calls.map(([error, context]) => [String(error), context]);
    expect(told).toEqual(
      result === "partial_refund"
        ? [["Error: the refunds of sale pay_1 cover only part of it: the download link stays, and no refund is booked", { area: "webhook.refund", level: "warning", tags: { path: "partial_refund", provider: "whop" } }]]
        : [],
    );
  });

  it("names the dispute when a lost dispute covers only part of the sale", async () => {
    revokeDownloadLinks.mockResolvedValue("partial_refund");
    await post([rail(refusal({ refund: { saleId: "pay_1", disputeId: "dp_1" } }))]);
    expect(String(vi.mocked(reportPaymentFault).mock.calls[0][0])).toContain("dispute dp_1 about sale pay_1 covers only part of it");
  });

  it.each([["the live rail", () => post([rail(refusal())])], ["a switched-off rail", () => post([], [rail(refusal())])]])("on %s, answers 503 and records nothing when the link cannot be ended", async (_name, send) => {
    revokeDownloadLinks.mockRejectedValue(new Error("down"));
    const res = await send();
    expect(res.status).toBe(503);
    expect(res.headers.get("retry-after")).toBeTruthy();
    expect(audit.rows).toBe(0);
  });

  it.each([["the live rail", () => post([rail(refusal())])], ["a switched-off rail", () => post([], [rail(refusal())])]])("on %s, asks for a retry when the link is ended but the notice cannot be recorded, and the retry records it once", async (_name, send) => {
    audit.down = true;
    expect((await send()).status).toBe(503);
    expect(audit.rows).toBe(0);
    audit.down = false;
    // Ending the link again is harmless: link_revocation.test.ts pins that a repeated notice changes nothing.
    expect((await send()).status).toBe(200);
    expect(revokeDownloadLinks).toHaveBeenCalledTimes(2);
    expect(audit.rows).toBe(1);
  });

  // Ultrareview finding 7 (PR 206): a refund the switched-off rail's adapter maps as a valid event also ends the link. Before the
  // fix only a refused refund (the cases above) did, so a valid refund was recorded for review and the buyer kept a working link.
  const validRefund = (over: Record<string, unknown> = {}) => ({
    isValid: true,
    event: { eventType: "refund_issued", providerName: "whop", saleId: "pay_7", refundId: "rf_7", totalCents: 900, currency: "USD", settled: true, occurredAt: "2026-12-24T00:00:00Z", rawPayload: {}, ...over },
  });

  it("on a switched-off rail, a valid settled refund ends the link in major units, then records the notice", async () => {
    const res = await post([], [rail(validRefund())]);
    expect(res.status).toBe(200);
    expect(revokeDownloadLinks).toHaveBeenCalledWith({ providerName: "whop", saleId: "pay_7", refundId: "rf_7", refunded: { amount: 9, currency: "USD" } }, expect.any(AbortSignal));
    expect(audit.rows).toBe(1);
  });

  it("on a switched-off rail, a valid refund with three-decimal currency is converted by its own minor unit", async () => {
    await post([], [rail(validRefund({ totalCents: 12345, currency: "kwd" }))]);
    expect(revokeDownloadLinks).toHaveBeenCalledWith(expect.objectContaining({ refunded: { amount: 12.345, currency: "KWD" } }), expect.any(AbortSignal));
  });

  it("on a switched-off rail, a valid refund with no amount is a full reversal (adapters refuse partials before emitting)", async () => {
    await post([], [rail(validRefund({ totalCents: undefined, currency: undefined }))]);
    expect(revokeDownloadLinks).toHaveBeenCalledWith(expect.objectContaining({ saleId: "pay_7", refunded: "full" }), expect.any(AbortSignal));
  });

  it("on a switched-off rail, a valid refund in an unknown currency is passed with no amount, so revocation judges it unverified", async () => {
    await post([], [rail(validRefund({ currency: "ZZZ" }))]);
    const notice = revokeDownloadLinks.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(notice).toMatchObject({ saleId: "pay_7", refundId: "rf_7" });
    expect(Object.hasOwn(notice, "refunded")).toBe(false);
  });

  it("on a switched-off rail, a valid refund answers 503 and records nothing when the link cannot be ended", async () => {
    revokeDownloadLinks.mockRejectedValue(new Error("down"));
    const res = await post([], [rail(validRefund())]);
    expect(res.status).toBe(503);
    expect(audit.rows).toBe(0);
  });

  it("on a switched-off rail, an unsettled or unverifiable refund and a sale leave links alone, as on the main path", async () => {
    await post([], [rail(validRefund({ settled: false }))]);
    await post([], [rail(validRefund({ amountUnverifiable: true }))]);
    await post([], [rail({ isValid: true, event: { eventType: "sale_completed", providerName: "whop", saleId: "pay_8" } })]);
    expect(revokeDownloadLinks).not.toHaveBeenCalled();
  });

  it("on a switched-off rail, ends the link of every refund in a batched delivery", async () => {
    await post([], [rail({ ...validRefund(), followingEvents: [{ ...validRefund().event, saleId: "pay_9", refundId: "rf_9" }] })]);
    expect(revokeDownloadLinks.mock.calls.map((c) => (c[0] as { saleId: string }).saleId)).toEqual(["pay_7", "pay_9"]);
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
    ["a Polar refund with order_id", { type: "refund.created", data: { id: "rf_polar", order_id: "ord_1" } }, { sale_id: "ord_1", refund_id: "rf_polar" }],
    ["a refund that names no payment", { type: "refund.created", data: { id: "rf_1", payment: null } }, { sale_id: undefined, refund_id: "rf_1" }],
    ["a refund with several references", { type: "refund.created", data: { id: "rf_1", transaction_id: "txn_1", payment_id: "pay_1", payment: { id: "pay_2" }, order_id: "ord_3" } }, { sale_id: "txn_1", refund_id: "rf_1" }],
    ["a refund where empty and whitespace refs do not shadow fallback", { type: "refund.created", data: { id: " rf_1 ", transaction_id: "", payment_id: "   ", payment: { id: "pay_2" } } }, { sale_id: "pay_2", refund_id: "rf_1" }],
    ["a refund with empty id and no payment", { type: "refund.created", data: { id: "   ", payment: null } }, { sale_id: undefined, refund_id: null }],
    ["an uppercase refund event with no payment", { type: "REFUND.CREATED", data: { id: "rf_upper", payment: null } }, { sale_id: undefined, refund_id: "rf_upper" }],
    ["an empty type falling back to event_type", { type: "", event_type: "adjustment.created", data: { id: "adj_2", transaction_id: null } }, { sale_id: undefined, refund_id: "adj_2" }],
    ["a refund with array payment shape", { type: "refund.created", data: { id: "rf_arr", payment: [] } }, { sale_id: undefined, refund_id: "rf_arr" }],
    ["a refund event name we have not seen", { type: "refund.canceled", data: { id: "rf_c", payment: null } }, { sale_id: undefined, refund_id: "rf_c" }],
    ["a refund event name with two suffixes", { type: "refund.created.v2", data: { id: "rf_v2" } }, { sale_id: undefined, refund_id: "rf_v2" }],
    ...DEFAULT_PAYMENT_PROVIDERS.whop.dispute_events!.flatMap((eventName): Array<[string, unknown, unknown]> => [
      [`${eventName} that names its payment`, { type: eventName, data: { id: "own_1", payment: { id: "pay_1" } } }, { sale_id: "pay_1", refund_id: "own_1" }],
      [`${eventName} that names no payment`, { type: eventName, data: { id: "own_1", payment_id: null } }, { sale_id: undefined, refund_id: "own_1" }],
    ]),
    ["a dispute being opened", { type: "dispute.opened", data: { id: "dp_1" } }, { sale_id: undefined, refund_id: "dp_1" }],
    ["a non-refund mentioning refundable", { type: "payment.non_refundable", data: { id: "pay_nr" } }, { sale_id: "pay_nr" }],
    ["a non-refund policy event", { type: "refund_policy.updated", data: { id: "pol_1" } }, { sale_id: "pol_1" }],
    ["a non-refund adjustment preview", { type: "subscription.adjustment_preview", data: { id: "sub_1" } }, { sale_id: "sub_1" }],
    ["a non-refund carrying payment_id", { type: "payment.succeeded", data: { id: "evt_1", payment_id: "pay_1" } }, { sale_id: "pay_1" }],
    ["a payment", { type: "payment.succeeded", data: { id: "pay_1" } }, { sale_id: "pay_1" }],
  ])("the audit row names the payment, and the refund beside it: %s", async (_name, body, expected) => {
    await post([rail(refusal())], [], JSON.stringify(body));
    const { sale_id, refund_id } = audit.last?.details ?? {};
    const want = expected as { sale_id?: string; refund_id?: string | null };
    expect({ sale_id, refund_id }).toStrictEqual({ sale_id: want.sale_id, refund_id: want.refund_id });
    // What PostgREST stores: supabase-js sends the row through JSON.stringify, so an undefined id is dropped, not written as null.
    const stored = JSON.parse(JSON.stringify(audit.last?.details ?? {})) as Record<string, unknown>;
    expect(Object.hasOwn(stored, "sale_id")).toBe(want.sale_id !== undefined);
    expect(Object.hasOwn(stored, "refund_id")).toBe(want.refund_id !== undefined);
    expect(stored.sale_id).toBe(want.sale_id);
    expect(stored.refund_id).toBe(want.refund_id);
  });

  it.each([
    ["the live rail", (body: string) => post([rail(refusal())], [], body)],
    ["a switched-off rail", (body: string) => post([], [rail(refusal())], body)],
  ])("on %s, carries refund_id without sale_id on WEBHOOK_503_RETRYING when a paymentless refund fails revocation", async (_name, send) => {
    revokeDownloadLinks.mockRejectedValue(new Error("down"));
    const res = await send(JSON.stringify({ type: "refund.created", data: { id: "rf_503", payment: null } }));
    expect(res.status).toBe(503);
    const stored = JSON.parse(JSON.stringify(audit.last?.details ?? {})) as Record<string, unknown>;
    expect(Object.hasOwn(stored, "sale_id")).toBe(false);
    expect(stored.refund_id).toBe("rf_503");
    expect(stored.reason).toBe("link_revocation_failed");
  });

  it("satisfies every generated PICT pairwise row in refund_audit_context.rows.tsv", async () => {
    const tsvPath = fileURLToPath(new URL("../../../../../../docs/testing/pairwise/refund_audit_context.rows.tsv", import.meta.url));
    const [headerLine, ...lines] = readFileSync(tsvPath, "utf8").trim().split(/\r?\n/);
    const cols = headerLine.split("\t");
    const rows = lines.map((line) => Object.fromEntries(line.split("\t").map((v, i) => [cols[i], v])));
    expect(rows.length).toBeGreaterThanOrEqual(20);

    const evMap: Record<string, string> = {
      refund_lower: "refund.created",
      refund_upper: "REFUND.CREATED",
      adjustment: "adjustment.created",
      non_refund_substring: "payment.non_refundable",
      payment: "payment.succeeded",
    };

    for (const r of rows) {
      audit.last = undefined;
      const ev = evMap[r.event_class];
      const data: Record<string, unknown> = {};
      if (r.own_id === "present") data.id = "own_1";
      else if (r.own_id === "whitespace") data.id = "   ";
      if (r.transaction_id === "present") data.transaction_id = "txn_1";
      else if (r.transaction_id === "empty") data.transaction_id = "";
      if (r.payment_id === "present") data.payment_id = "pay_1";
      else if (r.payment_id === "whitespace") data.payment_id = "  ";
      if (r.payment_nested === "obj_id") data.payment = { id: "nested_1" };
      else if (r.payment_nested === "null") data.payment = null;
      else if (r.payment_nested === "array") data.payment = [];
      if (r.order_id === "present") data.order_id = "ord_1";

      const body: Record<string, unknown> = { data };
      if (r.event_field === "type") body.type = ev;
      else if (r.event_field === "event_type") body.event_type = ev;
      else if (r.event_field === "both_nonempty") {
        // When both fields are non-empty, `type` must win over `event_type`.
        const isRef = r.event_class === "refund_lower" || r.event_class === "refund_upper" || r.event_class === "adjustment";
        body.type = ev;
        body.event_type = isRef ? "payment.succeeded" : "refund.created";
      } else { body.type = ""; body.event_type = ev; }

      await post([rail(refusal())], [], JSON.stringify(body));
      const last = audit.last as { details: Record<string, unknown> } | undefined;
      const stored = JSON.parse(JSON.stringify(last?.details ?? {})) as Record<string, unknown>;
      const ownId = r.own_id === "present" ? "own_1" : undefined;
      const paymentId =
        (r.transaction_id === "present" ? "txn_1" : undefined) ??
        (r.payment_id === "present" ? "pay_1" : undefined) ??
        (r.payment_nested === "obj_id" ? "nested_1" : undefined) ??
        (r.order_id === "present" ? "ord_1" : undefined);
      const isRefund = r.event_class === "refund_lower" || r.event_class === "refund_upper" || r.event_class === "adjustment";
      const wantSale = isRefund ? paymentId : (paymentId ?? ownId);
      const wantRefund = isRefund ? (ownId ?? null) : undefined;

      expect(Object.hasOwn(stored, "sale_id"), JSON.stringify(r)).toBe(wantSale !== undefined);
      expect(Object.hasOwn(stored, "refund_id"), JSON.stringify(r)).toBe(wantRefund !== undefined);
      expect(stored.sale_id, JSON.stringify(r)).toBe(wantSale);
      expect(stored.refund_id, JSON.stringify(r)).toBe(wantRefund);
    }
  });
});
