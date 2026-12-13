// Wave 7.2: Polar refund parsing must distinguish "amount supplied" from "amount
// lost". Polar ALWAYS sends order_id + amount + tax_amount on refunds and supports
// partial refunds, so a refund missing/malforming any of them is a 400 — never an
// amount-less event the ledger would treat as a full reversal.
import { describe, it, expect, afterEach, vi } from "vitest";
import crypto from "node:crypto";

const reportFaultMock = vi.hoisted(() => vi.fn());
vi.mock("../../../../payments/src/fault_reporter.ts", () => ({
  reportPaymentFault: (...args: unknown[]) => reportFaultMock(...args),
}));

import { PolarAdapter, POLAR_WEBHOOK_TOLERANCE_SECONDS } from "../polar.adapter.ts";
import { GLOBAL } from "../../../../payments/src/settings_registry.ts";
import type { IgnoredEvent, RefundIssuedEvent } from "../../../domain/payments/payments.port.ts";

const KEY = "wave72-polar-adapter-test-key";

function signed(payload: string) {
  const id = "whid_refund_0001";
  const ts = Math.floor(Date.now() / 1000).toString();
  const sig = crypto.createHmac("sha256", Buffer.from(KEY, "utf8")).update(`${id}.${ts}.${payload}`).digest("base64");
  return { "webhook-id": id, "webhook-timestamp": ts, "webhook-signature": `v1,${sig}` };
}

const refund = (data: Record<string, unknown>) =>
  JSON.stringify({ type: "refund.created", data: { id: "rf_1", order_id: "ord_1", amount: 3500, tax_amount: 400, status: "succeeded", created_at: "2026-09-30T00:00:00.000Z", ...data } });

function parse(body: string) {
  vi.stubEnv("POLAR_WEBHOOK_SECRET", KEY);
  return new PolarAdapter().parseAndValidateWebhook(signed(body), body);
}

describe("PolarAdapter refund parsing (Wave 7.2)", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("maps a well-formed refund: saleId = order_id, totalCents = amount + tax_amount", async () => {
    const res = await parse(refund({}));
    expect(res.isValid).toBe(true);
    const ev = (res as { event: RefundIssuedEvent }).event;
    expect(ev).toMatchObject({ eventType: "refund_issued", saleId: "ord_1", refundId: "rf_1", totalCents: 3900 });
  });

  it.each([
    ["amount missing", { amount: undefined }],
    ["amount malformed (string)", { amount: "3500" }],
    ["amount negative", { amount: -1 }],
    ["tax_amount missing", { tax_amount: undefined }],
    ["order_id missing (cannot link to a sale)", { order_id: undefined }],
    ["order_id empty", { order_id: "" }],
    ["status missing", { status: undefined }],
    ["status outside the known set", { status: "reversed" }],
  ])("rejects a refund with %s → 400, no event", async (_label, patch) => {
    const res = await parse(refund(patch));
    expect(res.isValid).toBe(false);
    expect((res as { httpStatus?: number }).httpStatus).toBe(400);
  });

  // Pending, failed and canceled refunds are NOT applied to the ledger, but they are parsed and surfaced as
  // unsettled so manual review sees them (the use case flags them as MANUAL_REVIEW_REQUIRED_REFUND).
  it.each(["pending", "failed", "canceled"])("surfaces a %s refund as unsettled (not applied, not dropped)", async (status) => {
    const res = await parse(refund({ status }));
    expect(res.isValid).toBe(true);
    const ev = (res as { event: RefundIssuedEvent }).event;
    expect(ev).toMatchObject({ eventType: "refund_issued", saleId: "ord_1", totalCents: 3900, settled: false });
  });

  it("a succeeded refund is marked settled", async () => {
    const res = await parse(refund({}));
    expect((res as { event: RefundIssuedEvent }).event.settled).toBe(true);
  });

  // Wave 7.3 safe-integer guards: JSON numbers past Number.MAX_SAFE_INTEGER (or a
  // sum past it) would silently lose cents precision in amount + tax_amount.
  it.each([
    ["amount beyond MAX_SAFE_INTEGER", { amount: Number.MAX_SAFE_INTEGER + 2, tax_amount: 0 }],
    ["amount + tax_amount sum beyond MAX_SAFE_INTEGER", { amount: Number.MAX_SAFE_INTEGER, tax_amount: 1 }],
  ])("rejects a refund with %s → 400 (safe-integer guard)", async (_label, patch) => {
    const res = await parse(refund(patch));
    expect(res.isValid).toBe(false);
    expect((res as { httpStatus?: number }).httpStatus).toBe(400);
  });
});

// Sharp-edges audit 2026-10-01: a validly signed delivery must only be trusted
// inside the replay window — otherwise a captured webhook can be replayed
// later. Timestamps are SECONDS; a fixed fake clock makes the boundary
// deterministic (timestamp factories are evaluated AFTER the clock is set).
const FAKE_NOW_SECONDS = 1_700_000_000;

describe("PolarAdapter webhook replay window", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.useRealTimers();
  });

  function signedWithTs(payload: string, ts: number | string) {
    const id = "whid_replay_0001";
    const tsStr = ts.toString();
    const sig = crypto.createHmac("sha256", Buffer.from(KEY, "utf8")).update(`${id}.${tsStr}.${payload}`).digest("base64");
    return { "webhook-id": id, "webhook-timestamp": tsStr, "webhook-signature": `v1,${sig}` };
  }

  function parseWithTs(payload: string, ts: number | string) {
    vi.stubEnv("POLAR_WEBHOOK_SECRET", KEY);
    return new PolarAdapter().parseAndValidateWebhook(signedWithTs(payload, ts), payload);
  }

  it.each<[string, () => number | string]>([
    ["a fresh timestamp", () => FAKE_NOW_SECONDS],
    ["a timestamp exactly at the tolerance boundary (300s old)", () => FAKE_NOW_SECONDS - POLAR_WEBHOOK_TOLERANCE_SECONDS],
    ["a timestamp exactly at the tolerance boundary (300s ahead)", () => FAKE_NOW_SECONDS + POLAR_WEBHOOK_TOLERANCE_SECONDS],
  ])("accepts a signature over %s", async (_label, tsOf) => {
    vi.useFakeTimers();
    vi.setSystemTime(FAKE_NOW_SECONDS * 1000);
    const res = await parseWithTs(refund({}), tsOf());
    expect(res.isValid).toBe(true);
  });

  it.each<[string, () => number | string]>([
    ["301s old", () => FAKE_NOW_SECONDS - (POLAR_WEBHOOK_TOLERANCE_SECONDS + 1)],
    ["301s in the future", () => FAKE_NOW_SECONDS + POLAR_WEBHOOK_TOLERANCE_SECONDS + 1],
    ["non-numeric", () => "not-a-timestamp"],
  ])("rejects a timestamp %s → 401 outside the N-second tolerance", async (_label, tsOf) => {
    vi.useFakeTimers();
    vi.setSystemTime(FAKE_NOW_SECONDS * 1000);
    const res = await parseWithTs(refund({}), tsOf());
    expect(res.isValid).toBe(false);
    expect((res as { httpStatus?: number }).httpStatus).toBe(401);
    expect((res as { error?: string }).error).toBe(`Webhook timestamp outside the ${POLAR_WEBHOOK_TOLERANCE_SECONDS}-second tolerance`);
  });
});

// A bad signature is refused in every environment. The gate used to apply only when
// NODE_ENV=production, so outside production an unsigned delivery reached the parser.
describe("PolarAdapter signature enforcement is unconditional", () => {
  afterEach(() => vi.unstubAllEnvs());

  it.each(["test", "development"])("rejects a bad signature with NODE_ENV=%s", async (env) => {
    vi.stubEnv("POLAR_WEBHOOK_SECRET", KEY);
    vi.stubEnv("NODE_ENV", env);
    const body = refund({});
    const res = await new PolarAdapter().parseAndValidateWebhook({ ...signed(body), "webhook-signature": "v1,AAAA" }, body);
    expect(res.isValid).toBe(false);
    expect((res as { httpStatus?: number }).httpStatus).toBe(401);
  });
});

// Review round (cubic/CodeRabbit): an empty sale id and a repeated header are refused, not mis-keyed or thrown.
describe("PolarAdapter review fixes", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("refuses a sale with an empty id (it would collapse idempotency and ledger lookups onto one key)", async () => {
    vi.stubEnv("POLAR_WEBHOOK_SECRET", KEY);
    const body = JSON.stringify({ type: "order.paid", data: { id: "", paid: true, total_amount: 900, currency: "usd", created_at: "2026-11-04T00:00:00.000Z", customer: { email: "b@example.com" }, product_id: "p" } });
    const res = await new PolarAdapter().parseAndValidateWebhook(signed(body), body);
    expect(res.isValid).toBe(false);
    expect((res as { httpStatus?: number }).httpStatus).toBe(400);
  });

  it("a repeated (array-valued) webhook header is a controlled 401, not a thrown error", async () => {
    vi.stubEnv("POLAR_WEBHOOK_SECRET", KEY);
    const body = refund({});
    const h = signed(body);
    const res = await new PolarAdapter().parseAndValidateWebhook({ ...h, "webhook-id": [h["webhook-id"], "dup"] } as never, body);
    expect(res.isValid).toBe(false);
    expect((res as { httpStatus?: number }).httpStatus).toBe(401);
  });

  it("carries the refund currency so the ledger's mismatch guard can see a cross-currency refund", async () => {
    vi.stubEnv("POLAR_WEBHOOK_SECRET", KEY);
    const res = await new PolarAdapter().parseAndValidateWebhook(signed(refund({ currency: "eur" })), refund({ currency: "eur" }));
    expect(res.isValid).toBe(true);
    expect((res as { event: RefundIssuedEvent }).event.currency).toBe("EUR");
  });
});

// A correctly signed body that is not JSON is permanent: 400, so the provider stops retrying it.
describe("PolarAdapter non-JSON body with a valid signature", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("returns 400, not a retryable 500", async () => {
    vi.stubEnv("POLAR_WEBHOOK_SECRET", KEY);
    const body = "{ not json";
    const res = await new PolarAdapter().parseAndValidateWebhook(signed(body), body);
    expect(res.isValid).toBe(false);
    expect((res as { httpStatus?: number }).httpStatus).toBe(400);
  });
});

// An internal failure (not a schema or JSON error) while parsing a verified delivery must stay retryable: 500.
describe("PolarAdapter internal errors stay retryable", () => {
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

  it("a non-schema exception during parse returns 500, not a terminal 400", async () => {
    vi.stubEnv("POLAR_WEBHOOK_SECRET", KEY);
    const body = refund({});
    const spy = vi.spyOn(JSON, "parse").mockImplementationOnce(() => { throw new Error("transient internal failure"); });
    const res = await new PolarAdapter().parseAndValidateWebhook(signed(body), body);
    spy.mockRestore();
    expect(res.isValid).toBe(false);
    expect((res as { httpStatus?: number }).httpStatus).toBe(500);
  });

  it("includes branding theme query parameter on createCheckout links", async () => {
    const out = await new PolarAdapter().createCheckout({
      productId: "polar_prod_1",
      userId: "u1",
      buyerEmail: "buyer@example.com",
      successUrl: "https://expanpress.com/books/ada/thanks",
    });
    const parsed = new URL(out.checkoutUrl);
    expect(parsed.searchParams.get("email")).toBe("buyer@example.com");
    expect(parsed.searchParams.get("theme")).toBe(GLOBAL.branding.theme_mode);
  });
});

describe("PolarAdapter ADR 0069 claim, pre-auth silence, non-sale ignore, and union field tag", () => {
  afterEach(() => {
    reportFaultMock.mockClear();
    vi.unstubAllEnvs();
  });

  it("canHandleWebhook accepts any signed JSON object with a string type and never reports invalid JSON pre-auth", () => {
    const adapter = new PolarAdapter();
    const headers = signed("{}");
    expect(adapter.canHandleWebhook(headers, JSON.stringify({ type: "subscription.created", data: {} }))).toBe(true);
    expect(adapter.canHandleWebhook(headers, "{not json")).toBe(false);
    expect(reportFaultMock).not.toHaveBeenCalled();
  });

  it("answers 200 ignored and reports a validly signed non-sale Polar event", async () => {
    vi.stubEnv("POLAR_WEBHOOK_SECRET", KEY);
    const body = JSON.stringify({ type: "subscription.created", data: { id: "sub_1" } });
    const res = await new PolarAdapter().parseAndValidateWebhook(signed(body), body);
    expect(res.isValid).toBe(true);
    if (!res.isValid) throw new Error(res.error);
    const ev = res.event as IgnoredEvent;
    expect(ev.eventType).toBe("ignored");
    expect(ev.providerName).toBe("polar");
    expect(reportFaultMock).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ area: "polar.adapter", level: "warning", tags: { path: "non_sale_ignored" } }),
    );
  });

  it("unwraps Zod union errors so Sentry gets the real failing field path for refund and sale payloads", async () => {
    vi.stubEnv("POLAR_WEBHOOK_SECRET", KEY);
    const badRefund = refund({ amount: undefined });
    const refundRes = await new PolarAdapter().parseAndValidateWebhook(signed(badRefund), badRefund);
    expect(refundRes).toMatchObject({ isValid: false, httpStatus: 400 });
    expect(reportFaultMock).toHaveBeenLastCalledWith(
      expect.any(Error),
      expect.objectContaining({ area: "polar.adapter", level: "warning", tags: { path: "schema", field: "data.amount" } }),
    );

    reportFaultMock.mockClear();
    const badSale = JSON.stringify({ type: "order.paid", data: { id: "ord_1", currency: "USD" } });
    const saleRes = await new PolarAdapter().parseAndValidateWebhook(signed(badSale), badSale);
    expect(saleRes).toMatchObject({ isValid: false, httpStatus: 400 });
    expect(reportFaultMock).toHaveBeenLastCalledWith(
      expect.any(Error),
      expect.objectContaining({ area: "polar.adapter", level: "warning", tags: { path: "schema", field: "data.total_amount" } }),
    );
  });
});
