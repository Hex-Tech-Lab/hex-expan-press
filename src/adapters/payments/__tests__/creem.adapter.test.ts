import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import crypto from "node:crypto";
import { CreemAdapter } from "../creem.adapter.ts";
import { GLOBAL, PAYMENT_PROVIDERS } from "../../../../payments/src/settings_registry.ts";

// Use the inline registry defaults, not a local data/settings/providers.json. A providers file that omits a rail
// makes the rail's tests fail for a reason unrelated to the code under test, so the expected rails are fixed on every machine.
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, existsSync: () => false };
});

const SECRET = "whsec_test_creem_fixture";

function sign(body: string, secret = SECRET): string {
  return crypto.createHmac("sha256", secret).update(body).digest("hex");
}

function checkoutCompleted(overrides: Record<string, unknown> = {}, orderOverrides: Record<string, unknown> = {}) {
  return JSON.stringify({
    id: "evt_test_1",
    eventType: "checkout.completed",
    created_at: 1728734325927,
    object: {
      id: "ch_test_1",
      mode: "live",
      metadata: { order_ref: "order-ref-123" },
      order: {
        id: "ord_test_1",
        status: "paid",
        amount: 1900,
        amount_paid: 1900,
        currency: "usd",
        product: "prod_test_1",
        mode: "live",
        ...orderOverrides,
      },
      customer: { email: "buyer@example.com" },
      ...overrides,
    },
  });
}

function headersFor(body: string, secret = SECRET): Record<string, string> {
  return { "creem-signature": sign(body, secret), "content-type": "application/json" };
}

describe("CreemAdapter", () => {
  const adapter = new CreemAdapter();
  let prevSecret: string | undefined;

  beforeEach(() => {
    prevSecret = process.env.CREEM_WEBHOOK_SECRET;
    process.env.CREEM_WEBHOOK_SECRET = SECRET;
  });
  afterEach(() => {
    if (prevSecret === undefined) delete process.env.CREEM_WEBHOOK_SECRET;
    else process.env.CREEM_WEBHOOK_SECRET = prevSecret;
  });

  it("claims only requests that carry the creem-signature header", () => {
    expect(adapter.canHandleWebhook({ "creem-signature": "abc" })).toBe(true);
    expect(adapter.canHandleWebhook({ "webhook-signature": "abc" })).toBe(false);
  });

  it("returns 500 when the webhook secret is not configured", async () => {
    delete process.env.CREEM_WEBHOOK_SECRET;
    const body = checkoutCompleted();
    const r = await adapter.parseAndValidateWebhook(headersFor(body), body);
    expect(r).toMatchObject({ isValid: false, httpStatus: 500 });
  });

  it("returns 401 for a bad signature (verified by the SDK, not by us)", async () => {
    const body = checkoutCompleted();
    const r = await adapter.parseAndValidateWebhook(headersFor(body, "wrong-secret"), body);
    expect(r).toMatchObject({ isValid: false, httpStatus: 401 });
  });

  // The product must come from the provider's own order.product (the price Creem charged), never from metadata. Metadata
  // travels on the checkout link, where the buyer can edit it: a forged product_id must not pick the product that is released.
  it("takes the product only from order.product: a forged metadata.product_id is ignored (F-04c)", async () => {
    const body = checkoutCompleted({ metadata: { order_ref: "order-ref-123", product_id: "forged_other_product" } });
    const r = await adapter.parseAndValidateWebhook(headersFor(body), body);
    expect(r.isValid).toBe(true);
    if (!r.isValid || r.event.eventType !== "sale_completed") throw new Error("expected a sale_completed event");
    expect(r.event.productId).toBe("prod_test_1");
  });

  it("maps a paid live checkout.completed to sale_completed with our reference", async () => {
    const body = checkoutCompleted();
    const r = await adapter.parseAndValidateWebhook(headersFor(body), body);
    expect(r.isValid).toBe(true);
    if (!r.isValid) return;
    expect(r.event).toMatchObject({
      eventType: "sale_completed",
      providerName: "creem",
      saleId: "ord_test_1",
      productId: "prod_test_1",
      totalCents: 1900,
      currency: "USD",
      attributionId: "order-ref-123",
      buyerEmail: "buyer@example.com",
    });
    if (r.event.eventType === "sale_completed") {
      expect(r.event.buyerEmailHash).toMatch(/^[0-9a-f]{64}$/);
      expect(r.event.occurredAt).toBe(new Date(1728734325927).toISOString());
    }
  });

  it("books a 100%-off discounted checkout.completed (order and amount_paid 0) as a $0 sale_completed, not as invalid", async () => {
    // KYC P1: a Creem discount code that takes the order to $0 is a real, deliverable sale. A zero total is not a rejection.
    const body = checkoutCompleted({}, { amount: 0, amount_paid: 0 });
    const r = await adapter.parseAndValidateWebhook(headersFor(body), body);
    expect(r.isValid).toBe(true);
    if (!r.isValid) return;
    expect(r.event).toMatchObject({
      eventType: "sale_completed",
      providerName: "creem",
      saleId: "ord_test_1",
      totalCents: 0,
      currency: "USD",
      buyerEmail: "buyer@example.com",
    });
  });

  it("accepts and books a paid checkout.completed whose buyer email is not RFC-valid (no sale is refused on email format)", async () => {
    const oddEmail = "buyer name@example.com";
    const body = checkoutCompleted({ customer: { email: oddEmail } });
    const r = await adapter.parseAndValidateWebhook(headersFor(body), body);
    expect(r.isValid).toBe(true);
    if (!r.isValid) return;
    expect(r.event).toMatchObject({
      eventType: "sale_completed",
      providerName: "creem",
      saleId: "ord_test_1",
      buyerEmail: oddEmail,
    });
    if (r.event.eventType === "sale_completed") {
      expect(r.event.buyerEmailHash).toMatch(/^[0-9a-f]{64}$/);
    }
  });

  it("refuses test-mode deliveries when the test gate is closed (default)", async () => {
    const closed = new CreemAdapter({ accept: false, databaseRef: "test-branch-ref", supabaseUrl: "https://test-branch-ref.supabase.co" });
    const body = checkoutCompleted({ mode: "test" }, { mode: "test" });
    const r = await closed.parseAndValidateWebhook(headersFor(body), body);
    expect(r).toMatchObject({ isValid: false, httpStatus: 400 });
  });

  it("accepts test-mode deliveries only when the flag is on AND SUPABASE_URL is the configured test branch", async () => {
    const open = new CreemAdapter({ accept: true, databaseRef: "test-branch-ref", supabaseUrl: "https://test-branch-ref.supabase.co" });
    const body = checkoutCompleted({ mode: "test" }, { mode: "test" });
    const r = await open.parseAndValidateWebhook(headersFor(body), body);
    expect(r).toMatchObject({ isValid: true, event: { eventType: "sale_completed", providerName: "creem" } });
  });

  it("refuses test-mode when the flag is on but the database is production (fail closed)", async () => {
    const wrongDb = new CreemAdapter({ accept: true, databaseRef: "test-branch-ref", supabaseUrl: "https://hywqftbcjhfjegypzpzd.supabase.co" });
    const body = checkoutCompleted({ mode: "test" }, { mode: "test" });
    const r = await wrongDb.parseAndValidateWebhook(headersFor(body), body);
    expect(r).toMatchObject({ isValid: false, httpStatus: 400 });
  });

  it.each([
    "https://test-branch-ref.supabase.co.evil.example",
    "https://evil-test-branch-ref.supabase.co",
    "https://xtest-branch-ref.supabase.co",
    "not a url",
  ])("refuses test-mode when the database ref only appears inside another host (%s)", async (supabaseUrl) => {
    const lookalike = new CreemAdapter({ accept: true, databaseRef: "test-branch-ref", supabaseUrl });
    const body = checkoutCompleted({ mode: "test" }, { mode: "test" });
    const r = await lookalike.parseAndValidateWebhook(headersFor(body), body);
    expect(r).toMatchObject({ isValid: false, httpStatus: 400 });
  });

  it("refuses test-mode when no test database ref is configured, even with the flag on", async () => {
    const noRef = new CreemAdapter({ accept: true, databaseRef: "", supabaseUrl: "https://anything.supabase.co" });
    const body = checkoutCompleted({ mode: "test" }, { mode: "test" });
    const r = await noRef.parseAndValidateWebhook(headersFor(body), body);
    expect(r).toMatchObject({ isValid: false, httpStatus: 400 });
  });

  it("never changes live-mode handling, whatever the test gate says", async () => {
    const open = new CreemAdapter({ accept: true, databaseRef: "test-branch-ref", supabaseUrl: "https://test-branch-ref.supabase.co" });
    const body = checkoutCompleted();
    const r = await open.parseAndValidateWebhook(headersFor(body), body);
    expect(r).toMatchObject({ isValid: true, event: { eventType: "sale_completed" } });
  });

  it("ignores a checkout that is not paid", async () => {
    const body = checkoutCompleted({}, { status: "pending" });
    const r = await adapter.parseAndValidateWebhook(headersFor(body), body);
    expect(r).toMatchObject({ isValid: true, event: { eventType: "ignored" } });
  });

  it("refuses refund and dispute events with 422 so they reach manual review, never silently ignored", async () => {
    for (const eventType of ["refund.created", "dispute.created"]) {
      const body = JSON.stringify({ id: "evt_x", eventType, created_at: 1, object: {} });
      const r = await adapter.parseAndValidateWebhook(headersFor(body), body);
      expect(r).toMatchObject({ isValid: false, httpStatus: 422 });
    }
  });

  it("returns 400 for a verified body that is not checkout.completed-shaped", async () => {
    const body = JSON.stringify({ id: "evt_bad", eventType: "checkout.completed", created_at: 1, object: { nope: true } });
    const r = await adapter.parseAndValidateWebhook(headersFor(body), body);
    expect(r).toMatchObject({ isValid: false, httpStatus: 400 });
  });

  it("returns 400 when a validly signed body is not valid JSON (SyntaxError branch)", async () => {
    const body = "{not-valid-json";
    const r = await adapter.parseAndValidateWebhook(headersFor(body), body);
    expect(r).toMatchObject({
      isValid: false,
      httpStatus: 400,
      error: "Schema validation failed: body is not valid JSON",
    });
  });

  it.each([
    ["string", "2026-11-16T00:00:00Z"],
    ["missing", undefined],
  ])("returns 400 when createdAt is not a number (%s)", async (_label, createdAt) => {
    const parsed = JSON.parse(checkoutCompleted()) as Record<string, unknown>;
    if (createdAt === undefined) delete parsed.created_at;
    else parsed.created_at = createdAt;
    const body = JSON.stringify(parsed);
    const r = await adapter.parseAndValidateWebhook(headersFor(body), body);
    expect(r).toMatchObject({
      isValid: false,
      httpStatus: 400,
      error: "Creem delivery has no event time",
    });
  });

  it("refuses to create checkouts on the buy path (product_rails serves static links)", async () => {
    await expect(adapter.createCheckout({ productId: "p", userId: "u", buyerEmail: "a@b.co", successUrl: "https://x.y" })).rejects.toThrow();
  });

  it("reads field extraction paths from PAYMENT_PROVIDERS.creem.field_map (B-09)", async () => {
    const fm = PAYMENT_PROVIDERS.creem.field_map as Record<string, string>;
    const origProduct = fm.product_id;
    const origAttr = fm.attribution_id;
    fm.product_id = "data.metadata.custom_prod";
    fm.attribution_id = "data.metadata.custom_ref";
    try {
      const body = checkoutCompleted({ metadata: { order_ref: "ignored", custom_prod: "prod_mapped_1", custom_ref: "yt:mapped" } });
      const r = await adapter.parseAndValidateWebhook(headersFor(body), body);
      expect(r.isValid).toBe(true);
      if (!r.isValid || r.event.eventType !== "sale_completed") throw new Error("expected sale_completed");
      expect(r.event.productId).toBe("prod_mapped_1");
      expect(r.event.attributionId).toBe("yt:mapped");
    } finally {
      fm.product_id = origProduct;
      fm.attribution_id = origAttr;
    }
  });
});

describe("CreemAdapter buyer consent (metadata buyer_email_consent)", () => {
  const consentKey = GLOBAL.delivery.buyer_consent_metadata_key;
  let adapter: CreemAdapter;
  let prevSecret: string | undefined;

  beforeEach(() => {
    adapter = new CreemAdapter();
    prevSecret = process.env.CREEM_WEBHOOK_SECRET;
    process.env.CREEM_WEBHOOK_SECRET = SECRET;
  });
  afterEach(() => {
    if (prevSecret === undefined) delete process.env.CREEM_WEBHOOK_SECRET;
    else process.env.CREEM_WEBHOOK_SECRET = prevSecret;
    vi.restoreAllMocks();
  });

  /** Sends a paid checkout whose metadata carries the consent key with `value` (or omits the key when `omit`). */
  async function consentFor(value: unknown, omit = false) {
    const metadata: Record<string, unknown> = { order_ref: "order-ref-123" };
    if (!omit) metadata[consentKey] = value;
    const body = checkoutCompleted({ metadata });
    const r = await adapter.parseAndValidateWebhook(headersFor(body), body);
    expect(r.isValid).toBe(true);
    if (!r.isValid || r.event.eventType !== "sale_completed") throw new Error("expected sale_completed");
    return r.event.buyerEmailConsent;
  }

  it.each([
    ["the string \"true\"", "true", true],
    ["the boolean true", true, true],
    ["the string \"false\"", "false", false],
    ["the boolean false", false, false],
  ])("records %s as buyerEmailConsent", async (_label, value, want) => {
    expect(await consentFor(value)).toBe(want);
  });

  it("leaves buyerEmailConsent undefined when the metadata key is absent", async () => {
    expect(await consentFor(undefined, true)).toBeUndefined();
  });

  it.each([
    ["null", null],
    ["the number 1", 1],
    ["the string \"yes\"", "yes"],
    ["the string \"TRUE\" (not exact)", "TRUE"],
    ["an empty string", ""],
  ])("treats %s as absent and warns only for non-null values", async (_label, value) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(await consentFor(value)).toBeUndefined();
    if (value === null) expect(warn).not.toHaveBeenCalled();
    else expect(warn).toHaveBeenCalledWith(expect.stringContaining(consentKey));
  });
});

describe("CreemAdapter refund.created and dispute.created", () => {
  const OPEN_GATE = { accept: true, databaseRef: "test-branch-ref", supabaseUrl: "https://test-branch-ref.supabase.co" };
  let prevSecret: string | undefined;
  let prevLive: string | undefined;
  let prevSandbox: string | undefined;

  beforeEach(() => {
    prevSecret = process.env.CREEM_WEBHOOK_SECRET;
    prevLive = process.env.CREEM_LIVE_WEBHOOK_SECRET;
    prevSandbox = process.env.CREEM_SANDBOX_WEBHOOK_SECRET;
    process.env.CREEM_WEBHOOK_SECRET = SECRET;
    delete process.env.CREEM_LIVE_WEBHOOK_SECRET;
    delete process.env.CREEM_SANDBOX_WEBHOOK_SECRET;
  });
  afterEach(() => {
    if (prevSecret === undefined) delete process.env.CREEM_WEBHOOK_SECRET;
    else process.env.CREEM_WEBHOOK_SECRET = prevSecret;
    if (prevLive === undefined) delete process.env.CREEM_LIVE_WEBHOOK_SECRET;
    else process.env.CREEM_LIVE_WEBHOOK_SECRET = prevLive;
    if (prevSandbox === undefined) delete process.env.CREEM_SANDBOX_WEBHOOK_SECRET;
    else process.env.CREEM_SANDBOX_WEBHOOK_SECRET = prevSandbox;
    vi.restoreAllMocks();
  });

  function refundBody(overrides: Record<string, unknown> = {}, txOverrides: Record<string, unknown> = {}, omitOrder = false) {
    const object: Record<string, unknown> = {
      id: "ref_3DB9NQFvk18TJwSqd0N6bd",
      object: "refund",
      mode: "live",
      status: "succeeded",
      refund_amount: 1210,
      refund_currency: "EUR",
      reason: "requested_by_customer",
      transaction: {
        id: "tran_5yMaWzAl3jxuGJMCOrYWwk",
        object: "transaction",
        amount: 1000,
        amount_paid: 1210,
        currency: "EUR",
        tax_amount: 210,
        status: "refunded",
        refunded_amount: 1210,
        order: "ord_4aDwWXjMLpes4Kj4XqNnUA",
        mode: "live",
        ...txOverrides,
      },
      checkout: { id: "ch_4l0N34kxo16AhRKUHFUuXr", object: "checkout" },
      order: {
        object: "order",
        id: "ord_4aDwWXjMLpes4Kj4XqNnUA",
        amount: 1000,
        amount_paid: 1210,
        currency: "EUR",
        mode: "live",
      },
      ...overrides,
    };
    if (omitOrder) delete object.order;
    return JSON.stringify({
      id: "evt_61eTsJHUgInFw2BQKhTiPV",
      eventType: "refund.created",
      created_at: 1728734351631,
      object,
    });
  }

  function disputeBody(overrides: Record<string, unknown> = {}) {
    return JSON.stringify({
      id: "evt_6mfLDL7P0NYwYQqCrICvDH",
      eventType: "dispute.created",
      created_at: 1750941264812,
      object: {
        id: "disp_6vSsOdTANP5PhOzuDlUuXE",
        object: "dispute",
        mode: "live",
        amount: 1331,
        currency: "EUR",
        transaction: {
          id: "tran_4Dk8CxWFdceRUQgMFhCCXX",
          amount_paid: 1331,
          currency: "EUR",
          order: "ord_57bf8042UmG8fFypxZrfnj",
          mode: "live",
        },
        order: { id: "ord_57bf8042UmG8fFypxZrfnj", mode: "live" },
        ...overrides,
      },
    });
  }

  it("maps a settled full refund.created with object.order as an object to a 422 refusal carrying refund: { saleId, refunded: 'full' }", async () => {
    const adapter = new CreemAdapter();
    const body = refundBody();
    const r = await adapter.parseAndValidateWebhook(headersFor(body), body);
    expect(r).toMatchObject({
      isValid: false,
      httpStatus: 422,
      reported: true,
      refund: { saleId: "ord_4aDwWXjMLpes4Kj4XqNnUA", refunded: "full" },
    });
  });

  it("accepts object.order as a plain string and matches checkout.completed's saleId", async () => {
    const adapter = new CreemAdapter();
    const saleRaw = checkoutCompleted({}, { id: "ord_match_1" });
    const sale = await adapter.parseAndValidateWebhook(headersFor(saleRaw), saleRaw);
    expect(sale.isValid).toBe(true);
    if (!sale.isValid || sale.event.eventType !== "sale_completed") throw new Error("expected sale_completed");

    const refRaw = refundBody({ order: "ord_match_1" }, { order: "ord_match_1" });
    const r = await adapter.parseAndValidateWebhook(headersFor(refRaw), refRaw);
    expect(r).toMatchObject({
      isValid: false,
      httpStatus: 422,
      reported: true,
      refund: { saleId: sale.event.saleId, refunded: "full" },
    });
  });

  it("falls back to object.transaction.order when object.order is omitted", async () => {
    const adapter = new CreemAdapter();
    const body = refundBody({}, { order: "ord_tx_only_1" }, true);
    const r = await adapter.parseAndValidateWebhook(headersFor(body), body);
    expect(r).toMatchObject({
      isValid: false,
      httpStatus: 422,
      reported: true,
      refund: { saleId: "ord_tx_only_1", refunded: "full" },
    });
  });

  it("compares refund_amount with transaction.amount_paid, not order.amount_paid (cross-currency checkout)", async () => {
    const adapter = new CreemAdapter();
    const body = refundBody({
      refund_amount: 1210,
      refund_currency: "eur",
      order: { id: "ord_fx_1", amount_paid: 1300, currency: "USD", mode: "live" },
    }, {
      amount_paid: 1210,
      currency: "EUR",
      order: "ord_fx_1",
    });
    const r = await adapter.parseAndValidateWebhook(headersFor(body), body);
    expect(r).toMatchObject({
      isValid: false,
      httpStatus: 422,
      reported: true,
      refund: { saleId: "ord_fx_1", refunded: "full" },
    });
  });

  it.each([
    ["partial refund", { refund_amount: 600 }, {}],
    ["over-refund", { refund_amount: 1300 }, {}],
    ["zero refund of a zero payment", { refund_amount: 0 }, { amount_paid: 0 }],
    ["pending status", { status: "pending" }, {}],
    ["requiresAction status", { status: "requiresAction" }, {}],
    ["failed status", { status: "failed" }, {}],
    ["canceled status", { status: "canceled" }, {}],
    ["missing transaction.amount_paid", {}, { amount_paid: undefined }],
    ["null transaction.amount_paid", {}, { amount_paid: null }],
    ["currency mismatch", { refund_currency: "USD" }, { currency: "EUR" }],
    ["missing refund id", { id: "   " }, {}],
    ["conflicting order ids", { order: "ord_a" }, { order: "ord_b" }],
  ])("refuses %s loudly with 422 and no refund field so the link stays active", async (_label, over, txOver) => {
    const adapter = new CreemAdapter();
    const body = refundBody(over, txOver);
    const r = await adapter.parseAndValidateWebhook(headersFor(body), body);
    expect(r).toMatchObject({ isValid: false, httpStatus: 422, reported: true });
    expect((r as { refund?: unknown }).refund).toBeUndefined();
  });

  it("refuses a refund.created with no order id loudly and never guesses checkout, transaction, or refund id", async () => {
    const adapter = new CreemAdapter();
    const body = refundBody({}, { order: null }, true);
    const r = await adapter.parseAndValidateWebhook(headersFor(body), body);
    expect(r).toMatchObject({ isValid: false, httpStatus: 422, reported: true });
    expect((r as { refund?: unknown }).refund).toBeUndefined();
  });

  it("keeps dispute.created refused with 422 and no refund field", async () => {
    const adapter = new CreemAdapter();
    const body = disputeBody();
    const r = await adapter.parseAndValidateWebhook(headersFor(body), body);
    expect(r).toMatchObject({ isValid: false, httpStatus: 422 });
    expect((r as { refund?: unknown }).refund).toBeUndefined();
  });

  it("enforces Creem's sandbox/live mode rule on refund.created", async () => {
    const origEnv = PAYMENT_PROVIDERS.creem.secret_env;
    try {
      PAYMENT_PROVIDERS.creem.secret_env = "CREEM_LIVE_WEBHOOK_SECRET";
      process.env.CREEM_LIVE_WEBHOOK_SECRET = SECRET;
      const testOnLive = refundBody({ mode: "test", order: { id: "ord_4aDwWXjMLpes4Kj4XqNnUA", mode: "test" } }, { mode: "test" });
      const conflict = await new CreemAdapter(OPEN_GATE).parseAndValidateWebhook(headersFor(testOnLive), testOnLive);
      expect(conflict).toMatchObject({ isValid: false, httpStatus: 422, reported: true });
      expect((conflict as { refund?: unknown }).refund).toBeUndefined();

      PAYMENT_PROVIDERS.creem.secret_env = "CREEM_SANDBOX_WEBHOOK_SECRET";
      process.env.CREEM_SANDBOX_WEBHOOK_SECRET = SECRET;
      const closed = await new CreemAdapter({ accept: false, databaseRef: "test-branch-ref", supabaseUrl: "https://test-branch-ref.supabase.co" })
        .parseAndValidateWebhook(headersFor(testOnLive), testOnLive);
      expect(closed).toMatchObject({ isValid: false, httpStatus: 400 });
      expect((closed as { refund?: unknown }).refund).toBeUndefined();

      const open = await new CreemAdapter(OPEN_GATE).parseAndValidateWebhook(headersFor(testOnLive), testOnLive);
      expect(open).toMatchObject({
        isValid: false,
        httpStatus: 422,
        reported: true,
        refund: { saleId: "ord_4aDwWXjMLpes4Kj4XqNnUA", refunded: "full" },
      });
    } finally {
      PAYMENT_PROVIDERS.creem.secret_env = origEnv;
    }
  });
});
