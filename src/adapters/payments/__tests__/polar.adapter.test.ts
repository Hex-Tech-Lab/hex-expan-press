// Wave 7.2: Polar refund parsing must distinguish "amount supplied" from "amount
// lost". Polar ALWAYS sends order_id + amount + tax_amount on refunds and supports
// partial refunds, so a refund missing/malforming any of them is a 400 — never an
// amount-less event the ledger would treat as a full reversal.
import { describe, it, expect, afterEach, vi } from "vitest";
import crypto from "node:crypto";
import { PolarAdapter, POLAR_WEBHOOK_TOLERANCE_SECONDS, polarServerEnvironment } from "../polar.adapter.ts";
import { GLOBAL } from "../../../../payments/src/settings_registry.ts";
import type { RefundIssuedEvent } from "../../../domain/payments/payments.port.ts";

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

// Sale mode: Polar's payload carries no live/test flag, so the adapter takes the sale's provider mode from
// POLAR_ENVIRONMENT. An unset value must refuse the sale (providerMode undefined), never guess a mode.
describe("PolarAdapter sale provider mode (POLAR_ENVIRONMENT)", () => {
  afterEach(() => vi.unstubAllEnvs());

  const sale = JSON.stringify({
    type: "order.paid",
    data: { id: "ord_mode_1", product_id: "prod_1", total_amount: 980, currency: "usd", created_at: "2026-11-29T00:00:00.000Z", customer: { email: "buyer@example.com" }, paid: true },
  });

  it("refuses to guess: POLAR_ENVIRONMENT unset gives providerMode undefined", async () => {
    vi.stubEnv("POLAR_WEBHOOK_SECRET", KEY);
    vi.stubEnv("POLAR_ENVIRONMENT", "");
    vi.stubEnv("VERCEL_ENV", "");
    const res = await new PolarAdapter().parseAndValidateWebhook(signed(sale), sale);
    expect(res.isValid).toBe(true);
    expect((res as { event: { providerMode?: string } }).event.providerMode).toBeUndefined();
  });

  it("sandbox environment sets providerMode sandbox", async () => {
    vi.stubEnv("POLAR_WEBHOOK_SECRET", KEY);
    vi.stubEnv("POLAR_ENVIRONMENT", "sandbox");
    vi.stubEnv("VERCEL_ENV", "");
    const res = await new PolarAdapter().parseAndValidateWebhook(signed(sale), sale);
    expect((res as { event: { providerMode?: string } }).event.providerMode).toBe("sandbox");
  });

  it("production environment on a production deploy sets providerMode live", async () => {
    vi.stubEnv("POLAR_WEBHOOK_SECRET", KEY);
    vi.stubEnv("POLAR_ENVIRONMENT", "production");
    vi.stubEnv("VERCEL_ENV", "production");
    const res = await new PolarAdapter().parseAndValidateWebhook(signed(sale), sale);
    expect((res as { event: { providerMode?: string } }).event.providerMode).toBe("live");
  });

  it("a sandbox setting on a production deploy is refused (fails closed, like Paddle)", async () => {
    vi.stubEnv("POLAR_WEBHOOK_SECRET", KEY);
    vi.stubEnv("POLAR_ENVIRONMENT", "sandbox");
    vi.stubEnv("VERCEL_ENV", "production");
    const res = await new PolarAdapter().parseAndValidateWebhook(signed(sale), sale);
    expect((res as { event: { providerMode?: string } }).event.providerMode).toBeUndefined();
  });
});

describe("polarServerEnvironment", () => {
  it("is null for unset, unknown, or empty values", () => {
    // Read the real environment defaults, with both variables stubbed, so the result never depends on the host machine.
    vi.stubEnv("POLAR_ENVIRONMENT", "");
    vi.stubEnv("VERCEL_ENV", "");
    expect(polarServerEnvironment()).toBeNull();
    expect(polarServerEnvironment("staging", undefined)).toBeNull();
    expect(polarServerEnvironment("", undefined)).toBeNull();
    vi.unstubAllEnvs();
  });
  it("returns sandbox and production on a non-production deploy", () => {
    expect(polarServerEnvironment("sandbox", "preview")).toBe("sandbox");
    expect(polarServerEnvironment("production", "preview")).toBe("production");
  });
  it("refuses sandbox on a production deploy", () => {
    expect(polarServerEnvironment("sandbox", "production")).toBeNull();
  });
});

// Silent-failure audit (2026-11-29): the verification split must be pinned end to end, and a missing secret must be logged.
describe("PolarAdapter verification split (audit 2026-11-29)", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("a validly signed delivery of an unknown event type is a terminal 400, not a 500 retry", async () => {
    const body = JSON.stringify({ type: "subscription.updated", data: { id: "sub_1" } });
    const res = await parse(body);
    expect(res.isValid).toBe(false);
    expect((res as { httpStatus?: number }).httpStatus).toBe(400);
  });

  it("a missing POLAR_WEBHOOK_SECRET is a 500 (retryable) and is logged, not silent", async () => {
    vi.stubEnv("POLAR_WEBHOOK_SECRET", "");
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const body = refund({});
    const res = await new PolarAdapter().parseAndValidateWebhook(signed(body), body);
    expect(res.isValid).toBe(false);
    expect((res as { httpStatus?: number }).httpStatus).toBe(500);
    expect(errorSpy.mock.calls.some((c: unknown[]) => /POLAR_WEBHOOK_SECRET is not set/.test(String(c[0])))).toBe(true);
    errorSpy.mockRestore();
  });
});
