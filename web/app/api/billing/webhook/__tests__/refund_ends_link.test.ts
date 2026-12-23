import { fileURLToPath } from "node:url";
import { readFileSync } from "node:fs";
import crypto from "node:crypto";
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
      insert: (row: { details: Record<string, unknown> }) => ({ abortSignal: async () => ((audit.last = row), { error: null }) }),
      upsert: (row: { details: Record<string, unknown> }) => ({ abortSignal: async () => ((audit.rows += 1), (audit.last = row), { error: null }) }),
    }),
  }),
}));

import { createWebhookHandler } from "../handler";
import { CreemAdapter } from "../../../../../../src/adapters/payments/creem.adapter.ts";
import { PAYMENT_PROVIDERS } from "../../../../../../payments/src/settings_registry.ts";

const refusal = (over: Record<string, unknown> = {}) => ({
  isValid: false, error: "refund.created recorded for manual review", httpStatus: 422, reported: true, refund: { saleId: "pay_1", refunded: { amount: 9, currency: "usd" } }, ...over,
});
const rail = (result: unknown, claims = true) => ({ providerName: "whop", canHandleWebhook: () => claims, parseAndValidateWebhook: async () => result }) as never;
const post = (on: never[], off: never[] = [], body = "{}") =>
  createWebhookHandler(() => on, () => off, "whop")(new Request("https://expanpress.com/api/billing/webhook/whop", { method: "POST", body }) as unknown as NextRequest);

describe("billing webhook: a verified refund ends the download link", () => {
  beforeEach(() => {
    audit.rows = 0;
    audit.last = undefined;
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
    ["a Polar refund with order_id", { type: "refund.created", data: { id: "rf_polar", order_id: "ord_1" } }, { sale_id: "ord_1", refund_id: "rf_polar" }],
    ["a refund that names no payment", { type: "refund.created", data: { id: "rf_1", payment: null } }, { sale_id: undefined, refund_id: "rf_1" }],
    ["a refund with several references", { type: "refund.created", data: { id: "rf_1", transaction_id: "txn_1", payment_id: "pay_1", payment: { id: "pay_2" }, order_id: "ord_3" } }, { sale_id: "txn_1", refund_id: "rf_1" }],
    ["a refund where empty and whitespace refs do not shadow fallback", { type: "refund.created", data: { id: " rf_1 ", transaction_id: "", payment_id: "   ", payment: { id: "pay_2" } } }, { sale_id: "pay_2", refund_id: "rf_1" }],
    ["a refund with empty id and no payment", { type: "refund.created", data: { id: "   ", payment: null } }, { sale_id: undefined, refund_id: undefined }],
    ["an uppercase refund event with no payment", { type: "REFUND.CREATED", data: { id: "rf_upper", payment: null } }, { sale_id: undefined, refund_id: "rf_upper" }],
    ["an empty type falling back to event_type", { type: "", event_type: "adjustment.created", data: { id: "adj_2", transaction_id: null } }, { sale_id: undefined, refund_id: "adj_2" }],
    ["a refund with array payment shape", { type: "refund.created", data: { id: "rf_arr", payment: [] } }, { sale_id: undefined, refund_id: "rf_arr" }],
    ["a non-refund mentioning refundable", { type: "payment.non_refundable", data: { id: "pay_nr" } }, { sale_id: "pay_nr" }],
    ["a non-refund policy event", { type: "refund_policy.updated", data: { id: "pol_1" } }, { sale_id: "pol_1" }],
    ["a non-refund adjustment preview", { type: "subscription.adjustment_preview", data: { id: "sub_1" } }, { sale_id: "sub_1" }],
    ["a non-refund carrying payment_id", { type: "payment.succeeded", data: { id: "evt_1", payment_id: "pay_1" } }, { sale_id: "pay_1" }],
    ["a payment", { type: "payment.succeeded", data: { id: "pay_1" } }, { sale_id: "pay_1" }],
  ])("the audit row names the payment, and the refund beside it: %s", async (_name, body, expected) => {
    await post([rail(refusal())], [], JSON.stringify(body));
    const { sale_id, refund_id } = audit.last?.details ?? {};
    const want = expected as { sale_id?: string; refund_id?: string };
    expect({ sale_id, refund_id }).toStrictEqual({ sale_id: want.sale_id, refund_id: want.refund_id });
    // What PostgREST stores: supabase-js sends the row through JSON.stringify, so an undefined id is dropped, not written as null.
    const stored = JSON.parse(JSON.stringify(audit.last?.details ?? {})) as Record<string, unknown>;
    expect(Object.hasOwn(stored, "sale_id")).toBe(want.sale_id !== undefined);
    expect(Object.hasOwn(stored, "refund_id")).toBe(want.refund_id !== undefined);
    expect(stored.sale_id).toBe(want.sale_id);
    expect(stored.refund_id).toBe(want.refund_id);
  });

  it("carries refund_id without sale_id on WEBHOOK_503_RETRYING when a paymentless refund fails revocation", async () => {
    revokeDownloadLinks.mockRejectedValue(new Error("down"));
    const res = await post([rail(refusal())], [], JSON.stringify({ type: "refund.created", data: { id: "rf_503", payment: null } }));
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
      dispute: "dispute.created",
      non_refund_substring: "payment.non_refundable",
      payment: "payment.succeeded",
    };

    for (const r of rows) {
      audit.last = undefined;
      const ev = evMap[r.event_class];
      const isRefund =
        r.event_class === "refund_lower" ||
        r.event_class === "refund_upper" ||
        r.event_class === "adjustment" ||
        r.event_class === "dispute";

      if (r.envelope === "creem_object") {
        const obj: Record<string, unknown> = {};
        if (r.own_id === "present") obj.id = "ref_1";
        else if (r.own_id === "whitespace") obj.id = "   ";
        if (r.order_shape === "string") obj.order = "ord_str_1";
        else if (r.order_shape === "obj_id") obj.order = { id: "ord_obj_1" };
        else if (r.order_shape === "whitespace") obj.order = "   ";
        else if (r.order_shape === "array") obj.order = [];
        else if (r.order_shape === "null") obj.order = null;
        if (r.transaction_order === "present") obj.transaction = { order: "ord_tx_1" };
        else if (r.transaction_order === "empty") obj.transaction = { order: "" };

        const body = JSON.stringify({ eventType: ev, object: obj });
        const creemHandler = createWebhookHandler(
          () => [rail(refusal())],
          () => [],
          "creem",
        );
        await creemHandler(new Request("https://expanpress.com/api/billing/webhook/creem", { method: "POST", body }) as unknown as NextRequest);
        const last = audit.last as { details: Record<string, unknown> } | undefined;
        const stored = JSON.parse(JSON.stringify(last?.details ?? {})) as Record<string, unknown>;
        const wantRefund = isRefund && r.own_id === "present" ? "ref_1" : undefined;
        const wantSale =
          r.order_shape === "string"
            ? "ord_str_1"
            : r.order_shape === "obj_id"
              ? "ord_obj_1"
              : r.transaction_order === "present"
                ? "ord_tx_1"
                : undefined;

        expect(Object.hasOwn(stored, "sale_id"), JSON.stringify(r)).toBe(wantSale !== undefined);
        expect(Object.hasOwn(stored, "refund_id"), JSON.stringify(r)).toBe(wantRefund !== undefined);
        expect(stored.sale_id, JSON.stringify(r)).toBe(wantSale);
        expect(stored.refund_id, JSON.stringify(r)).toBe(wantRefund);
        continue;
      }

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
        body.type = ev;
        body.event_type = isRefund ? "payment.succeeded" : "refund.created";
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
      const wantSale = isRefund ? paymentId : (paymentId ?? ownId);
      const wantRefund = isRefund ? ownId : undefined;

      expect(Object.hasOwn(stored, "sale_id"), JSON.stringify(r)).toBe(wantSale !== undefined);
      expect(Object.hasOwn(stored, "refund_id"), JSON.stringify(r)).toBe(wantRefund !== undefined);
      expect(stored.sale_id, JSON.stringify(r)).toBe(wantSale);
      expect(stored.refund_id, JSON.stringify(r)).toBe(wantRefund);
    }
  });
});

describe("billing webhook: Creem refund ends the link and records ids from registry field_map", () => {
  const SECRET = "whsec_creem_handler_test";
  const sign = (body: string) => crypto.createHmac("sha256", SECRET).update(body).digest("hex");
  const creemPost = (body: string, on = true) => {
    const adapter = new CreemAdapter();
    const handler = createWebhookHandler(
      () => (on ? [adapter] : []),
      () => (on ? [] : [adapter]),
      "creem",
    );
    return handler(new Request("https://expanpress.com/api/billing/webhook/creem", {
      method: "POST",
      headers: { "creem-signature": sign(body), "content-type": "application/json" },
      body,
    }) as unknown as NextRequest);
  };
  const refundPayload = (over: Record<string, unknown> = {}, txOver: Record<string, unknown> = {}) =>
    JSON.stringify({
      id: "evt_creem_1",
      eventType: "refund.created",
      created_at: 1728734351631,
      object: {
        id: "ref_creem_1",
        mode: "live",
        status: "succeeded",
        refund_amount: 1210,
        refund_currency: "EUR",
        transaction: { id: "tran_1", amount_paid: 1210, currency: "EUR", order: "ord_creem_1", mode: "live", ...txOver },
        order: { id: "ord_creem_1", mode: "live" },
        ...over,
      },
    });

  beforeEach(() => {
    audit.rows = 0;
    audit.last = undefined;
    revokeDownloadLinks.mockReset().mockResolvedValue("revoked");
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.stubEnv("SUPABASE_URL", "https://supabase.test");
    vi.stubEnv("SUPABASE_SECRET_KEY", "test-secret-key");
    vi.stubEnv("CREEM_WEBHOOK_SECRET", SECRET);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it.each([["live rail", true], ["switched-off rail", false]])("ends the link on %s for a settled full Creem refund and records sale_id and refund_id", async (_name, on) => {
    const res = await creemPost(refundPayload(), on);
    expect(res.status).toBe(200);
    expect(revokeDownloadLinks).toHaveBeenCalledWith({ providerName: "creem", saleId: "ord_creem_1", refunded: "full" }, expect.any(AbortSignal));
    expect(audit.rows).toBe(1);
    const stored = JSON.parse(JSON.stringify(audit.last?.details ?? {})) as Record<string, unknown>;
    expect(stored).toMatchObject({ provider: "creem", sale_id: "ord_creem_1", refund_id: "ref_creem_1" });
  });

  it("answers 503 with sale_id and refund_id when ending the link of a Creem refund fails", async () => {
    revokeDownloadLinks.mockRejectedValue(new Error("down"));
    const res = await creemPost(refundPayload());
    expect(res.status).toBe(503);
    expect(res.headers.get("retry-after")).toBeTruthy();
    expect(audit.rows).toBe(0);
    const stored = JSON.parse(JSON.stringify(audit.last?.details ?? {})) as Record<string, unknown>;
    expect(stored).toMatchObject({ provider: "creem", sale_id: "ord_creem_1", refund_id: "ref_creem_1", reason: "link_revocation_failed" });
  });

  it("records a Creem dispute.created with sale_id and refund_id without ending the link", async () => {
    const body = JSON.stringify({
      id: "evt_disp_1",
      eventType: "dispute.created",
      created_at: 1750941264812,
      object: { id: "disp_1", mode: "live", order: "ord_disp_1", transaction: { order: "ord_disp_1", mode: "live" } },
    });
    const res = await creemPost(body);
    expect(res.status).toBe(200);
    expect(revokeDownloadLinks).not.toHaveBeenCalled();
    const stored = JSON.parse(JSON.stringify(audit.last?.details ?? {})) as Record<string, unknown>;
    expect(stored).toMatchObject({ provider: "creem", sale_id: "ord_disp_1", refund_id: "disp_1" });
  });

  it("reads Creem audit ids from PAYMENT_PROVIDERS.creem.field_map rather than hardcoded object paths", async () => {
    const orig = { ...(PAYMENT_PROVIDERS.creem.field_map as Record<string, unknown>) };
    PAYMENT_PROVIDERS.creem.field_map = {
      ...orig,
      event_type: "customEvent",
      refund_id: "envelope.refId",
      refund_sale_id: "envelope.orderRef",
      refund_sale_id_fallback: "envelope.backupOrder",
    };
    try {
      const body = JSON.stringify({
        customEvent: "refund.created",
        envelope: { refId: "ref_mapped_9", orderRef: "ord_mapped_9" },
      });
      const handler = createWebhookHandler(() => [rail(refusal())], () => [], "creem");
      await handler(new Request("https://expanpress.com/api/billing/webhook/creem", { method: "POST", body }) as unknown as NextRequest);
      const stored = JSON.parse(JSON.stringify(audit.last?.details ?? {})) as Record<string, unknown>;
      expect(stored).toMatchObject({ provider: "creem", sale_id: "ord_mapped_9", refund_id: "ref_mapped_9" });
    } finally {
      PAYMENT_PROVIDERS.creem.field_map = orig;
    }
  });
});
