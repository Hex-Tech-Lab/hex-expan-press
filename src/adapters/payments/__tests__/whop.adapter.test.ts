import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { readFileSync } from "node:fs";
// Native WhopAdapter tests: payloads are signed with standardwebhooks (matching Whop's wire format),
// and @whop/sdk paymentQuotes.retrieve is mocked with vi.fn (zero network calls).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Webhook } from "standardwebhooks";
import type { IgnoredEvent, SaleCompletedEvent } from "../../../domain/payments/payments.port.ts";

// Use the inline registry defaults, not a local data/settings/providers.json. A providers file that omits the Whop rail
// would make every test here fail with 500 "provider not configured", so the expected rail is fixed on every machine.
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, existsSync: () => false };
});

const retrieveQuoteMock = vi.fn();
const whopClientCtorMock = vi.fn(function () {
  return {
    paymentQuotes: {
      retrieve: retrieveQuoteMock,
    },
  };
});

vi.mock("@whop/sdk", () => ({
  WhopClient: whopClientCtorMock,
}));

let providerModeOverride: { active: boolean; value: unknown } = { active: false, value: undefined };
let saleEventOverride: { active: boolean; value: unknown } = { active: false, value: undefined };
// A partial whop registry entry merged over the real one, so a test can drop one field (for example base_urls) without editing the registry.
let whopSettingPatch: Record<string, unknown> | null = null;
// When true, the USD settlement currency gate is closed for this test only.
let usdGateClosed = false;

vi.mock("../../../../payments/src/settings_registry.ts", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../../../payments/src/settings_registry.ts")>();
  return {
    ...real,
    isAllowedCurrency: (code: string) => (usdGateClosed && code === "USD" ? false : real.isAllowedCurrency(code)),
    paymentProviderSetting: (name: string) => {
      const setting = real.paymentProviderSetting(name);
      if (name === "whop" && whopSettingPatch && setting) {
        return { ...setting, ...whopSettingPatch };
      }
      if (name === "whop" && saleEventOverride.active && setting) {
        return { ...setting, sale_event: saleEventOverride.value as never };
      }
      if (name === "whop" && providerModeOverride.active && setting) {
        return { ...setting, provider_mode: providerModeOverride.value as never };
      }
      return setting;
    },
  };
});

// Wraps reportPaymentFault so a test can assert which faults are reported. The real reporter still runs.
const reportFaultMock = vi.hoisted(() => vi.fn());
vi.mock("../../../../payments/src/fault_reporter.ts", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../../../payments/src/fault_reporter.ts")>();
  return {
    ...real,
    reportPaymentFault: (err: unknown, context: Parameters<typeof real.reportPaymentFault>[1]) => {
      reportFaultMock(err, context);
      real.reportPaymentFault(err, context);
    },
  };
});

const { WhopAdapter, parseUsdDecimalToCents, resolveWhopProviderMode } = await import("../whop.adapter.ts");

const SECRET = "fixture-webhook-secret-unit-only";
const API_KEY = "whop_test_sandbox_api_key_placeholder";
const MSG_ID = "msg_2Hh7cNativeTest";

function signed(payload: unknown, secret = SECRET, tsSeconds = Math.floor(Date.now() / 1000)) {
  const raw = typeof payload === "string" ? payload : JSON.stringify(payload);
  const sig = new Webhook(Buffer.from(secret, "utf8").toString("base64")).sign(MSG_ID, new Date(tsSeconds * 1000), raw);
  const headers: Record<string, string> = {
    "webhook-id": MSG_ID,
    "webhook-timestamp": String(tsSeconds),
    "webhook-signature": sig,
  };
  return { raw, headers };
}

const usd = (amount: string) => ({ amount, currency: "usd", decimals: 2, display_decimals: 2 });
const localCurrency = (amount: string, code: string) => ({ amount, currency: code, decimals: 2, display_decimals: 2 });

const SALE = {
  type: "payment.succeeded",
  data: {
    id: "pay_native_001",
    subtotal: usd("9.00"),
    tax_amount: usd("1.26"),
    tax_behavior: "exclusive",
    total: usd("10.26"),
    usd_total: usd("10.26"),
    presentment_total: usd("10.26"),
    presentment_tax_amount: usd("1.26"),
    customer_email: "buyer@example.com",
    product_id: "prod_native_001",
    paid_at: "2026-12-03T14:34:30.076Z",
    billing_address: { country: "US", city: "Austin", postal_code: "73301", state: "TX", line1: "1 Test St", line2: null, name: "Test Buyer" },
  },
};

const SALE_EGP_WITH_QUOTE = {
  ...SALE,
  data: {
    ...SALE.data,
    id: "pay_native_egp_001",
    presentment_total: localCurrency("565.22", "egp"),
    presentment_tax_amount: localCurrency("69.41", "egp"),
    quote_id: "pq_test_1",
  },
};

describe("WhopAdapter", () => {
  beforeEach(() => {
    vi.stubEnv("WHOP_SANDBOX_WEBHOOK_SECRET", SECRET);
    vi.stubEnv("WHOP_SANDBOX_API_KEY", API_KEY);
    // Sandbox booking is an explicit switch (S2) plus the database identity check (I1), both set here as a sandbox fixture.
    // The live switch (S3) is left unset, so it stays off as in production.
    vi.stubEnv("PAYMENTS_SANDBOX_CHECKOUT_ENABLED", "true");
    vi.stubEnv("PAYMENTS_SANDBOX_DATABASE_REF", "unitwhop");
    vi.stubEnv("SUPABASE_URL", "https://unitwhop.supabase.co");
    vi.stubEnv("PAYMENTS_LIVE_BOOKING_ENABLED", "");
    providerModeOverride = { active: false, value: undefined };
    whopSettingPatch = null;
    saleEventOverride = { active: false, value: undefined };
    retrieveQuoteMock.mockReset();
    whopClientCtorMock.mockClear();
    reportFaultMock.mockClear();
  });

  afterEach(() => {
    providerModeOverride = { active: false, value: undefined };
    whopSettingPatch = null;
    usdGateClosed = false;
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("logs and falls back to webhook-timestamp (seconds precision) when data.paid_at is missing", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const noPaidAt = { ...SALE, data: { ...SALE.data, paid_at: undefined } };
    const { raw, headers } = signed(noPaidAt);
    const res = await new WhopAdapter().parseAndValidateWebhook(headers, raw);
    expect(res.isValid).toBe(true);
    if (!res.isValid) throw new Error(res.error);
    const ev = res.event as SaleCompletedEvent;
    expect(ev.saleSnapshot).toMatchObject({ time_precision: "seconds" });
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("[whop.time] Error: data.paid_at missing or unparseable"));
  });

  it.each([
    ["creator_bio", "creator_bio"],
    ["creator_bio:click1", "creator_bio:click1"],
    ["a b<script>", undefined],
    [42, undefined],
    [undefined, undefined],
  ])("stores the link source %j from the payment metadata as %j, and books the sale either way", async (value, expected) => {
    const { raw, headers } = signed({ ...SALE, data: { ...SALE.data, metadata: value === undefined ? undefined : { reference_id: value } } });
    const res = await new WhopAdapter().parseAndValidateWebhook(headers, raw);
    if (!res.isValid) throw new Error(res.error);
    expect((res.event as SaleCompletedEvent).eventType).toBe("sale_completed");
    expect((res.event as SaleCompletedEvent).attributionId).toBe(expected);
  });

  it("reads the buyer's consent from the payment metadata the consent checkout set (F-1), and stores NULL without it", async () => {
    const key = (await import("../../../../payments/src/settings_registry.ts")).GLOBAL.delivery.buyer_consent_metadata_key;
    const cases: Array<[unknown, boolean | undefined]> = [["true", true], ["false", false], [undefined, undefined]];
    for (const [value, expected] of cases) {
      const metadata = value === undefined ? undefined : { [key]: value, product_id: "57596c19-c550-4bde-b17a-e87b86d005c5" };
      const { raw, headers } = signed({ ...SALE, data: { ...SALE.data, metadata } });
      const res = await new WhopAdapter().parseAndValidateWebhook(headers, raw);
      expect(res.isValid).toBe(true);
      if (!res.isValid) throw new Error(res.error);
      expect((res.event as SaleCompletedEvent).buyerEmailConsent).toBe(expected);
    }
  });
  it("returns 500, not 400, when the USD settlement currency gate is closed, so Whop retries instead of quarantining", async () => {
    usdGateClosed = true;
    const { raw, headers } = signed(SALE);
    const res = await new WhopAdapter().parseAndValidateWebhook(headers, raw);
    expect(res).toMatchObject({ isValid: false, httpStatus: 500, error: "USD not allowed by the currency gate" });
  });

  it("derives time_precision from the paid_at text: milliseconds with a fractional part, seconds without", async () => {
    const fractional = signed(SALE);
    const fracRes = await new WhopAdapter().parseAndValidateWebhook(fractional.headers, fractional.raw);
    expect(fracRes.isValid).toBe(true);
    if (!fracRes.isValid) throw new Error(fracRes.error);
    expect((fracRes.event as SaleCompletedEvent).saleSnapshot).toMatchObject({ time_precision: "milliseconds" });

    const wholeSecond = { ...SALE, data: { ...SALE.data, paid_at: "2026-12-03T14:34:30Z" } };
    const { raw, headers } = signed(wholeSecond);
    const res = await new WhopAdapter().parseAndValidateWebhook(headers, raw);
    expect(res.isValid).toBe(true);
    if (!res.isValid) throw new Error(res.error);
    const ev = res.event as SaleCompletedEvent;
    expect(ev.occurredAt).toBe("2026-12-03T14:34:30.000Z");
    expect(ev.saleSnapshot).toMatchObject({ time_precision: "seconds" });
  });

  it("maps a valid sale to integer cents, hashed email, ISO timestamp, and snapshot", async () => {
    const { raw, headers } = signed(SALE);
    const res = await new WhopAdapter().parseAndValidateWebhook(headers, raw);
    expect(res.isValid).toBe(true);
    if (!res.isValid) throw new Error(res.error);

    const ev = res.event as SaleCompletedEvent;
    expect(ev.eventType).toBe("sale_completed");
    expect(ev.providerName).toBe("whop");
    expect(ev.saleId).toBe("pay_native_001");
    expect(ev.productId).toBe("prod_native_001");
    expect(ev.totalCents).toBe(900);
    expect(Number.isInteger(ev.totalCents)).toBe(true);
    expect(ev.currency).toBe("USD");
    expect(ev.providerMode).toBe("sandbox");
    expect(ev.buyerEmail).toBe("buyer@example.com");
    expect(ev.buyerEmailHash).toMatch(/^[0-9a-f]{64}$/);
    expect(ev.occurredAt).toBe("2026-12-03T14:34:30.076Z");
    expect(ev.saleSnapshot).toMatchObject({
      occurred_at: "2026-12-03T14:34:30.076Z",
      time_precision: "milliseconds",
      settlement_currency: "USD",
      subtotal_usd: 9,
      tax_usd: 1.26,
      total_usd: 10.26,
      usd_total: 10.26,
      tax_rate_pct: 14,
      tax_behavior: "exclusive",
      presentment_currency: "USD",
      presentment_subtotal: 9,
      presentment_tax: 1.26,
      presentment_total: 10.26,
      fx_rate_presentment_per_usd: 1,
      fx_rate_low: 1,
      fx_rate_high: 1,
      fx_rate_exact: null,
      quote_id: null,
      billing_country: "US",
      provider_payment_id: "pay_native_001",
    });
    expect(retrieveQuoteMock).not.toHaveBeenCalled();
  });

  it("refuses a bad signature with 401", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { raw, headers } = signed(SALE, "fixture-wrong-secret");
    const res = await new WhopAdapter().parseAndValidateWebhook(headers, raw);
    expect(res).toMatchObject({ isValid: false, httpStatus: 401 });
    // The adapter sends no event: the route's deduped 401 report is the one event (cubic P2, PR 175).
    expect(res).not.toHaveProperty("reported");
    expect(reportFaultMock).not.toHaveBeenCalled();
  });

  it("refuses a missing or unknown provider_mode from the registry with 500", async () => {
    providerModeOverride = { active: true, value: undefined };
    const { raw, headers } = signed(SALE);
    const res = await new WhopAdapter().parseAndValidateWebhook(headers, raw);
    expect(res.isValid).toBe(false);
    if (res.isValid) throw new Error("expected refusal");
    expect(res.httpStatus).toBe(500);
    expect(res.error).toContain("provider_mode");
    expect(resolveWhopProviderMode({ provider_mode: undefined })).toBeNull();
  });

  it("the adapter does not decide booking: a verified sandbox sale parses even with S2 off (the engine refuses it)", async () => {
    vi.stubEnv("VERCEL_ENV", "preview");
    vi.stubEnv("PAYMENTS_SANDBOX_CHECKOUT_ENABLED", "false");
    const { raw, headers } = signed(SALE);
    const res = await new WhopAdapter().parseAndValidateWebhook(headers, raw);
    expect(res.isValid).toBe(true);
  });

  it("the adapter does not check I1: a sandbox sale parses with a mismatched SUPABASE_URL (the engine refuses it)", async () => {
    vi.stubEnv("SUPABASE_URL", "https://someothersandbox.supabase.co");
    const { raw, headers } = signed(SALE);
    const res = await new WhopAdapter().parseAndValidateWebhook(headers, raw);
    expect(res.isValid).toBe(true);
  });

  it("accepts a sandbox sale when S2 is on and the database identity matches, on a non-production runtime", async () => {
    vi.stubEnv("VERCEL_ENV", "preview");
    vi.stubEnv("NODE_ENV", "test");
    const { raw, headers } = signed(SALE);
    const res = await new WhopAdapter().parseAndValidateWebhook(headers, raw);
    expect(res.isValid).toBe(true);
  });

  it("keeps a three-decimal presentment subtotal exactly (KWD), never rounding it to two decimals", async () => {
    const kwd = {
      ...SALE,
      data: {
        ...SALE.data,
        id: "pay_native_kwd_001",
        presentment_total: localCurrency("3.152", "kwd"),
        presentment_tax_amount: localCurrency("0.387", "kwd"),
        quote_id: undefined,
      },
    };
    const { raw, headers } = signed(kwd);
    const res = await new WhopAdapter().parseAndValidateWebhook(headers, raw);
    expect(res.isValid).toBe(true);
    if (!res.isValid) throw new Error(res.error);
    expect((res.event as SaleCompletedEvent).saleSnapshot).toMatchObject({
      presentment_currency: "KWD",
      presentment_subtotal: 2.765,
      presentment_tax: 0.387,
      presentment_total: 3.152,
    });
  });

  it("records the exact FX rate on a successful paymentQuotes.retrieve lookup", async () => {
    retrieveQuoteMock.mockResolvedValueOnce({
      id: "pq_test_1",
      base_currency: "usd",
      currency: "egp",
      exchange_rate: "55.08968",
    });

    const { raw, headers } = signed(SALE_EGP_WITH_QUOTE);
    const res = await new WhopAdapter().parseAndValidateWebhook(headers, raw);
    expect(res.isValid).toBe(true);
    if (!res.isValid) throw new Error(res.error);

    expect(whopClientCtorMock).toHaveBeenCalledWith(
      expect.objectContaining({
        token: API_KEY,
        baseUrl: "https://sandbox-api.whop.com/api/v1",
      }),
    );
    expect(retrieveQuoteMock).toHaveBeenCalledTimes(1);
    expect(retrieveQuoteMock).toHaveBeenCalledWith({ id: "pq_test_1" }, expect.objectContaining({ abortSignal: expect.any(AbortSignal) }));

    const ev = res.event as SaleCompletedEvent;
    expect(ev.totalCents).toBe(900);
    expect(ev.saleSnapshot).toMatchObject({
      presentment_currency: "EGP",
      presentment_subtotal: 495.81,
      presentment_tax: 69.41,
      presentment_total: 565.22,
      fx_rate_presentment_per_usd: 55.0897,
      fx_rate_low: 55.08968,
      fx_rate_high: 55.08968,
      fx_rate_exact: "55.08968",
      fx_rate_source: "whop payment quote pq_test_1: exchange_rate, exact, fixed until expires_at",
      quote_id: "pq_test_1",
    });
  });

  it("keeps the derived interval, logs with console.error, and does not refuse the sale on quote failure", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const err = new Error("upstream quote service unavailable");
    err.name = "ServiceUnavailableError";
    retrieveQuoteMock.mockRejectedValueOnce(err);

    const { raw, headers } = signed(SALE_EGP_WITH_QUOTE);
    const res = await new WhopAdapter().parseAndValidateWebhook(headers, raw);
    expect(res.isValid).toBe(true);
    if (!res.isValid) throw new Error(res.error);

    expect(errSpy).toHaveBeenCalled();
    const ev = res.event as SaleCompletedEvent;
    expect(ev.totalCents).toBe(900);
    expect(ev.saleSnapshot).toMatchObject({
      fx_rate_presentment_per_usd: 55.0897,
      fx_rate_low: 55.062347,
      fx_rate_high: 55.117017,
      fx_rate_exact: null,
      quote_id: "pq_test_1",
    });
    expect(String(ev.saleSnapshot?.fx_rate_source)).toContain("derived from two rounded amounts");
    expect(String(ev.saleSnapshot?.fx_rate_source)).toContain("quote not used: quote lookup failed: ServiceUnavailableError");
  });

  it("refuses a quote whose base currency is not USD, and keeps the derived interval", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    retrieveQuoteMock.mockResolvedValueOnce({ id: "pq_test_1", base_currency: "eur", currency: "egp", exchange_rate: "55.08968" });
    const { raw, headers } = signed(SALE_EGP_WITH_QUOTE);
    const res = await new WhopAdapter().parseAndValidateWebhook(headers, raw);
    expect(res.isValid).toBe(true);
    if (!res.isValid) throw new Error(res.error);
    const snap = (res.event as SaleCompletedEvent).saleSnapshot;
    expect(snap?.fx_rate_exact).toBeNull();
    expect(snap).toMatchObject({ fx_rate_presentment_per_usd: 55.0897, fx_rate_low: 55.062347, fx_rate_high: 55.117017 });
    expect(String(snap?.fx_rate_source)).toContain("quote not used: quote base currency is EUR, not USD");
  });

  it("refuses a quote whose currency differs from the presentment currency, and keeps the derived interval", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    retrieveQuoteMock.mockResolvedValueOnce({ id: "pq_test_1", base_currency: "usd", currency: "gbp", exchange_rate: "55.08968" });
    const { raw, headers } = signed(SALE_EGP_WITH_QUOTE);
    const res = await new WhopAdapter().parseAndValidateWebhook(headers, raw);
    expect(res.isValid).toBe(true);
    if (!res.isValid) throw new Error(res.error);
    const snap = (res.event as SaleCompletedEvent).saleSnapshot;
    expect(snap?.fx_rate_exact).toBeNull();
    expect(snap).toMatchObject({ fx_rate_presentment_per_usd: 55.0897, fx_rate_low: 55.062347, fx_rate_high: 55.117017 });
    expect(String(snap?.fx_rate_source)).toContain("quote not used: quote currency GBP differs from presentment EGP");
  });

  it.each(["WHOP_LIVE_API_KEY", "WHOP_API_KEY"])("skips the quote lookup when the API key's name, %s, does not say the sale's mode", async (keyName) => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    whopSettingPatch = { api_key_env: keyName };
    vi.stubEnv(keyName, "unit-key");
    const { raw, headers } = signed(SALE_EGP_WITH_QUOTE);
    const res = await new WhopAdapter().parseAndValidateWebhook(headers, raw);
    expect(res.isValid).toBe(true);
    expect(whopClientCtorMock).not.toHaveBeenCalled();
    expect(errSpy).toHaveBeenCalledWith(expect.stringContaining(`the name ${keyName} does not say sandbox`));
  });

  it("skips the quote lookup without building a client when base_urls is missing from the registry, and keeps the interval", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    whopSettingPatch = { base_urls: null };
    const { raw, headers } = signed(SALE_EGP_WITH_QUOTE);
    const res = await new WhopAdapter().parseAndValidateWebhook(headers, raw);
    expect(res.isValid).toBe(true);
    if (!res.isValid) throw new Error(res.error);

    expect(whopClientCtorMock).not.toHaveBeenCalled();
    expect(retrieveQuoteMock).not.toHaveBeenCalled();
    expect(errSpy).toHaveBeenCalledWith(expect.stringContaining("base_urls.sandbox is not set in the settings registry"));
    const ev = res.event as SaleCompletedEvent;
    expect(ev.totalCents).toBe(900);
    expect(ev.saleSnapshot).toMatchObject({ fx_rate_exact: null, quote_id: "pq_test_1" });
    expect(String(ev.saleSnapshot?.fx_rate_source)).toContain("quote lookup skipped: base_urls.sandbox is not set in the settings registry");
  });

  it("disables SDK retries on the quote client so a failed lookup cannot spend the webhook budget", async () => {
    retrieveQuoteMock.mockResolvedValueOnce({ id: "pq_test_1", base_currency: "usd", currency: "egp", exchange_rate: "55.08968" });
    const { raw, headers } = signed(SALE_EGP_WITH_QUOTE);
    await new WhopAdapter().parseAndValidateWebhook(headers, raw);
    expect(whopClientCtorMock).toHaveBeenCalledWith(expect.objectContaining({ maxRetries: 0 }));
  });

  it("skips the quote lookup when the budget left is inside the registry reserve, so the sale's own reads keep their time", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { raw, headers } = signed(SALE_EGP_WITH_QUOTE);
    // 900 ms left, under the 1000 ms registry reserve: the quote lookup would leave no time for the downstream reads.
    const res = await new WhopAdapter().parseAndValidateWebhook(headers, raw, { deadlineAt: Date.now() + 900 });
    expect(res.isValid).toBe(true);
    if (!res.isValid) throw new Error(res.error);

    expect(retrieveQuoteMock).not.toHaveBeenCalled();
    const ev = res.event as SaleCompletedEvent;
    expect(String(ev.saleSnapshot?.fx_rate_source)).toContain("quote lookup skipped: webhook budget exhausted");
  });

  it("skips the quote lookup and keeps the interval when the webhook budget is already spent", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { raw, headers } = signed(SALE_EGP_WITH_QUOTE);
    const res = await new WhopAdapter().parseAndValidateWebhook(headers, raw, { deadlineAt: Date.now() - 1 });
    expect(res.isValid).toBe(true);
    if (!res.isValid) throw new Error(res.error);

    expect(retrieveQuoteMock).not.toHaveBeenCalled();
    const ev = res.event as SaleCompletedEvent;
    expect(ev.saleSnapshot).toMatchObject({ fx_rate_exact: null, quote_id: "pq_test_1" });
    expect(String(ev.saleSnapshot?.fx_rate_source)).toContain("quote lookup skipped: webhook budget exhausted");
  });

  it("refuses a tax amount above the pre-tax amount with 400 and never writes the row", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    // total 10.26 less tax 9.01 leaves 1.25 pre-tax, so the tax is above it (a rate above 100).
    const bad = { ...SALE, data: { ...SALE.data, subtotal: usd("9.00"), tax_amount: usd("9.01") } };
    const { raw, headers } = signed(bad);
    const res = await new WhopAdapter().parseAndValidateWebhook(headers, raw);
    expect(res).toMatchObject({ isValid: false, httpStatus: 400, error: "Whop tax_amount exceeds the pre-tax amount" });
    expect(warnSpy).toHaveBeenCalledWith("[whop.refused] Error: refused: tax_amount exceeds pre-tax amount");
  });

  it("books an inclusive-tax sale at the pre-tax amount, not the gross price (tax is already inside the total)", async () => {
    // Whop: subtotal 10.00 with 1.67 tax inside it. The buyer paid 10.00, of which 1.67 is tax Whop remits.
    const inclusive = {
      ...SALE,
      data: { ...SALE.data, subtotal: usd("10.00"), tax_amount: usd("1.67"), tax_behavior: "inclusive", total: usd("10.00"), usd_total: usd("10.00") },
    };
    const { raw, headers } = signed(inclusive);
    const res = await new WhopAdapter().parseAndValidateWebhook(headers, raw);
    expect(res.isValid).toBe(true);
    if (!res.isValid) throw new Error(res.error);
    const ev = res.event as SaleCompletedEvent;
    expect(ev.totalCents).toBe(833);
    expect(ev.saleSnapshot).toMatchObject({ subtotal_usd: 10, tax_usd: 1.67, total_usd: 10, tax_rate_pct: 20.05, tax_behavior: "inclusive" });
  });

  it("books a discounted exclusive-tax sale at the price the buyer paid, not the pre-discount subtotal", async () => {
    // Whop: subtotal 10.00 before a 1.00 discount. total 9.90 is the discounted price plus 0.90 exclusive tax.
    const discounted = {
      ...SALE,
      data: { ...SALE.data, subtotal: usd("10.00"), tax_amount: usd("0.90"), tax_behavior: "exclusive", total: usd("9.90"), usd_total: usd("9.90") },
    };
    const { raw, headers } = signed(discounted);
    const res = await new WhopAdapter().parseAndValidateWebhook(headers, raw);
    expect(res.isValid).toBe(true);
    if (!res.isValid) throw new Error(res.error);
    const ev = res.event as SaleCompletedEvent;
    expect(ev.totalCents).toBe(900);
    expect(ev.saleSnapshot).toMatchObject({ subtotal_usd: 10, tax_usd: 0.9, total_usd: 9.9, tax_rate_pct: 10 });
  });

  it("books a discounted sale with no tax at the discounted total", async () => {
    const promoNoTax = {
      ...SALE,
      data: { ...SALE.data, subtotal: usd("10.00"), tax_amount: null, tax_behavior: null, total: usd("9.00"), usd_total: usd("9.00") },
    };
    const { raw, headers } = signed(promoNoTax);
    const res = await new WhopAdapter().parseAndValidateWebhook(headers, raw);
    expect(res.isValid).toBe(true);
    if (!res.isValid) throw new Error(res.error);
    const ev = res.event as SaleCompletedEvent;
    expect(ev.totalCents).toBe(900);
    expect(ev.saleSnapshot).toMatchObject({ subtotal_usd: 10, tax_usd: 0, total_usd: 9, tax_rate_pct: 0 });
  });

  it("records a null FX rate, not Infinity, when the derived rate overflows", async () => {
    // presentment ~1e307 over total 0.01 makes the derived rate exceed the finite range. Recording Infinity would fail the insert.
    const overflow = {
      ...SALE,
      data: {
        ...SALE.data,
        subtotal: usd("0.01"),
        tax_amount: null,
        tax_behavior: null,
        total: usd("0.01"),
        usd_total: usd("0.01"),
        presentment_total: { amount: `1${"0".repeat(307)}`, currency: "egp", decimals: 2, display_decimals: 2 },
        presentment_tax_amount: null,
      },
    };
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { raw, headers } = signed(overflow);
    const res = await new WhopAdapter().parseAndValidateWebhook(headers, raw);
    expect(res.isValid).toBe(true);
    if (!res.isValid) throw new Error(res.error);
    expect((res.event as SaleCompletedEvent).saleSnapshot?.fx_rate_presentment_per_usd).toBeNull();
    expect(warnSpy).toHaveBeenCalledWith("[whop.fx] Error: FX rate is not finite; recorded as not recorded");
    // The interval overflows too, so it is absent rather than Infinity.
    expect((res.event as SaleCompletedEvent).saleSnapshot).toMatchObject({ fx_rate_low: null, fx_rate_high: null });
  });

  it("records a null FX rate when a finite rate exceeds numeric(14,4), so the sale is not refused", async () => {
    // presentment 100000000000.00 over total 0.01 is a finite rate of 1e13, above the 9999999999.9999 the column holds.
    const huge = {
      ...SALE,
      data: {
        ...SALE.data,
        subtotal: usd("0.01"),
        tax_amount: null,
        tax_behavior: null,
        total: usd("0.01"),
        usd_total: usd("0.01"),
        presentment_total: localCurrency("100000000000.00", "egp"),
        presentment_tax_amount: null,
      },
    };
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { raw, headers } = signed(huge);
    const res = await new WhopAdapter().parseAndValidateWebhook(headers, raw);
    expect(res.isValid).toBe(true);
    if (!res.isValid) throw new Error(res.error);
    expect((res.event as SaleCompletedEvent).saleSnapshot?.fx_rate_presentment_per_usd).toBeNull();
    expect(warnSpy).toHaveBeenCalledWith("[whop.fx] Error: FX rate exceeds numeric(14,4); recorded as not recorded");
  });

  it("names the source as not recorded when a derived rate exists but numeric(14,4) cannot store it, so the row never reads as recorded", async () => {
    // Same overflow sale as the numeric(14,4) test above: the rate is finite and non-null, but the stored value is null.
    const overflow = {
      ...SALE,
      data: {
        ...SALE.data,
        subtotal: usd("0.01"),
        tax_amount: null,
        tax_behavior: null,
        total: usd("0.01"),
        usd_total: usd("0.01"),
        presentment_total: localCurrency("100000000000.00", "egp"),
        presentment_tax_amount: null,
      },
    };
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { raw, headers } = signed(overflow);
    const res = await new WhopAdapter().parseAndValidateWebhook(headers, raw);
    expect(res.isValid).toBe(true);
    if (!res.isValid) throw new Error(res.error);
    const snap = (res.event as SaleCompletedEvent).saleSnapshot;
    expect(snap?.fx_rate_presentment_per_usd).toBeNull();
    expect(String(snap?.fx_rate_source)).toMatch(/^not recorded: the rate cannot be stored exactly \(.+\)$/);
  });

  it("records no FX interval when the presentment is at or below its half unit, so no negative low bound is stored", async () => {
    // presentment 0.01 with 0 decimals has a half unit of 0.5, which is above the amount. The low bound would be negative.
    const tiny = {
      ...SALE,
      data: {
        ...SALE.data,
        subtotal: usd("10.00"),
        tax_amount: null,
        tax_behavior: null,
        total: usd("10.00"),
        usd_total: usd("10.00"),
        presentment_total: { amount: "0.01", currency: "egp", decimals: 0, display_decimals: 0 },
        presentment_tax_amount: null,
      },
    };
    const { raw, headers } = signed(tiny);
    const res = await new WhopAdapter().parseAndValidateWebhook(headers, raw);
    expect(res.isValid).toBe(true);
    if (!res.isValid) throw new Error(res.error);
    expect((res.event as SaleCompletedEvent).saleSnapshot).toMatchObject({ fx_rate_low: null, fx_rate_high: null });
  });

  it("refuses a presentment tax in a different currency from the presentment total, with 400", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const mismatch = {
      ...SALE,
      data: { ...SALE.data, presentment_total: localCurrency("565.22", "egp"), presentment_tax_amount: usd("1.26") },
    };
    const { raw, headers } = signed(mismatch);
    const res = await new WhopAdapter().parseAndValidateWebhook(headers, raw);
    expect(res).toMatchObject({
      isValid: false,
      httpStatus: 400,
      error: "Whop presentment tax currency differs from the presentment total currency",
    });
    expect(warnSpy).toHaveBeenCalledWith("[whop.refused] Error: refused: presentment tax currency differs from presentment total currency");
  });

  it("records a null FX rate, not zero, when the presentment total is zero", async () => {
    const zeroPresentment = {
      ...SALE,
      data: { ...SALE.data, presentment_total: localCurrency("0.00", "egp"), presentment_tax_amount: localCurrency("0.00", "egp") },
    };
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { raw, headers } = signed(zeroPresentment);
    const res = await new WhopAdapter().parseAndValidateWebhook(headers, raw);
    expect(res.isValid).toBe(true);
    if (!res.isValid) throw new Error(res.error);
    expect((res.event as SaleCompletedEvent).saleSnapshot?.fx_rate_presentment_per_usd).toBeNull();
    expect(warnSpy).toHaveBeenCalledWith("[whop.fx] Error: FX rate rounds to zero; recorded as not recorded");
  });

  it("refuses a presentment tax above the presentment total for an inclusive sale too, not only exclusive", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const bad = {
      ...SALE,
      data: {
        ...SALE.data,
        tax_behavior: "inclusive",
        presentment_total: localCurrency("10.00", "egp"),
        presentment_tax_amount: localCurrency("10.01", "egp"),
      },
    };
    const { raw, headers } = signed(bad);
    const res = await new WhopAdapter().parseAndValidateWebhook(headers, raw);
    expect(res).toMatchObject({
      isValid: false,
      httpStatus: 400,
      error: "Whop presentment_tax_amount exceeds the presentment total",
    });
    expect(warnSpy).toHaveBeenCalledWith("[whop.refused] Error: refused: presentment_tax_amount exceeds presentment_total");
  });

  it("refuses a pre-tax amount above a zero subtotal with 400, because a discount cannot raise the price", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const bad = { ...SALE, data: { ...SALE.data, subtotal: usd("0.00"), tax_amount: usd("1.26") } };
    const { raw, headers } = signed(bad);
    const res = await new WhopAdapter().parseAndValidateWebhook(headers, raw);
    expect(res).toMatchObject({ isValid: false, httpStatus: 400, error: "Whop total less tax exceeds the subtotal" });
    expect(warnSpy).toHaveBeenCalledWith("[whop.refused] Error: refused: total less tax exceeds subtotal");
  });

  it("refuses a presentment tax above the presentment total with 400, so no negative presentment subtotal is written", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const bad = {
      ...SALE,
      data: {
        ...SALE.data,
        tax_behavior: "exclusive",
        presentment_total: localCurrency("10.00", "egp"),
        presentment_tax_amount: localCurrency("10.01", "egp"),
      },
    };
    const { raw, headers } = signed(bad);
    const res = await new WhopAdapter().parseAndValidateWebhook(headers, raw);
    expect(res).toMatchObject({
      isValid: false,
      httpStatus: 400,
      error: "Whop presentment_tax_amount exceeds the presentment total",
    });
    expect(warnSpy).toHaveBeenCalledWith("[whop.refused] Error: refused: presentment_tax_amount exceeds presentment_total");
  });

  it("returns 500 for an internal verification fault, not 400, so Whop retries instead of quarantining the sale", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const { headers } = signed(SALE);
    const res = await new WhopAdapter().parseAndValidateWebhook(headers, 123 as unknown as string);
    expect(res).toMatchObject({ isValid: false, httpStatus: 500, error: "Whop webhook verification failed internally" });
    expect(errSpy).toHaveBeenCalledWith(expect.stringMatching(/^\[whop\.verify\] \w+: /));
  });

  it("does not call the quote API for a USD presentment, which is already exact, even when a quote_id is attached", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const usdWithQuote = { ...SALE, data: { ...SALE.data, id: "pay_usd_quote_001", quote_id: "pq_test_usd" } };
    const { raw, headers } = signed(usdWithQuote);
    const res = await new WhopAdapter().parseAndValidateWebhook(headers, raw);
    expect(res.isValid).toBe(true);
    expect(retrieveQuoteMock).not.toHaveBeenCalled();
  });

  it("refuses a quote exchange_rate that is not a positive decimal, and keeps the derived interval", async () => {
    retrieveQuoteMock.mockResolvedValueOnce({ id: "pq_test_1", base_currency: "usd", currency: "egp", exchange_rate: "0" });
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { raw, headers } = signed(SALE_EGP_WITH_QUOTE);
    const res = await new WhopAdapter().parseAndValidateWebhook(headers, raw);
    expect(res.isValid).toBe(true);
    if (!res.isValid) throw new Error(res.error);
    const snap = (res.event as SaleCompletedEvent).saleSnapshot;
    expect(snap?.fx_rate_exact).toBeNull();
    expect(String(snap?.fx_rate_source)).toContain("quote not used: quote exchange_rate is not a positive finite number");
  });

  it("does not apply a quote rate when the presentment currency is not recorded", async () => {
    retrieveQuoteMock.mockResolvedValueOnce({ id: "pq_test_1", base_currency: "usd", currency: "egp", exchange_rate: "55.08968" });
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { presentment_total: _pt, presentment_tax_amount: _pt2, ...rest } = SALE.data;
    const noPresentment = { ...SALE, data: { ...rest, quote_id: "pq_test_1" } };
    const { raw, headers } = signed(noPresentment);
    const res = await new WhopAdapter().parseAndValidateWebhook(headers, raw);
    expect(res.isValid).toBe(true);
    if (!res.isValid) throw new Error(res.error);
    const snap = (res.event as SaleCompletedEvent).saleSnapshot;
    expect(snap?.fx_rate_exact).toBeNull();
    expect(snap?.fx_rate_presentment_per_usd).toBeNull();
  });

  it("refuses a bare-number amount (not a decimal Money string) with 400", async () => {
    const bad = { ...SALE, data: { ...SALE.data, subtotal: { ...SALE.data.subtotal, amount: 900 } } };
    const { raw, headers } = signed(bad);
    const res = await new WhopAdapter().parseAndValidateWebhook(headers, raw);
    expect(res).toMatchObject({ isValid: false, httpStatus: 400 });
  });

  it("refuses negative amounts and >2 decimal places for USD settlement with 400", async () => {
    for (const badAmount of ["-1.00", "9.005", "1e2", "0x10", ""]) {
      const bad = { ...SALE, data: { ...SALE.data, subtotal: usd(badAmount) } };
      const { raw, headers } = signed(bad);
      const res = await new WhopAdapter().parseAndValidateWebhook(headers, raw);
      expect(res).toMatchObject({ isValid: false, httpStatus: 400 });
    }
    expect(parseUsdDecimalToCents("1050.00")).toBe(105000);
    expect(parseUsdDecimalToCents("9.5")).toBe(950);
    expect(parseUsdDecimalToCents("9")).toBe(900);
    expect(parseUsdDecimalToCents("9.005")).toBeUndefined();
    expect(parseUsdDecimalToCents("-0.01")).toBeUndefined();
    expect(parseUsdDecimalToCents(900)).toBeUndefined();
  });

  it("refuses non-USD settlement on subtotal or total with 400", async () => {
    const badSubtotal = { ...SALE, data: { ...SALE.data, subtotal: localCurrency("495.81", "egp") } };
    const subRes = await new WhopAdapter().parseAndValidateWebhook(signed(badSubtotal).headers, signed(badSubtotal).raw);
    expect(subRes).toMatchObject({ isValid: false, httpStatus: 400 });

    const badTotal = { ...SALE, data: { ...SALE.data, total: localCurrency("565.22", "eur") } };
    const totRes = await new WhopAdapter().parseAndValidateWebhook(signed(badTotal).headers, signed(badTotal).raw);
    expect(totRes).toMatchObject({ isValid: false, httpStatus: 400 });
  });

  // PR1 gate M2: a signed non-sale event keeps its 200 "ignored" answer, but it is reported through the fault reporter so it is visible.
  it("returns eventType ignored for non-sale event types, and reports the ignored event through the fault reporter", async () => {
    reportFaultMock.mockClear();
    const { raw, headers } = signed({ type: "payment.pending", data: { id: "pay_pending_1" } });
    const res = await new WhopAdapter().parseAndValidateWebhook(headers, raw);
    expect(res.isValid).toBe(true);
    if (!res.isValid) throw new Error(res.error);
    const ev = res.event as IgnoredEvent;
    expect(ev.eventType).toBe("ignored");
    expect(ev.providerName).toBe("whop");
    const reported = reportFaultMock.mock.calls.find(([, ctx]) => ctx?.area === "whop.adapter");
    expect(reported).toBeDefined();
    expect(reported?.[1]).toMatchObject({ level: "warning", tags: { path: "non_sale_ignored" } });
  });

  it("canHandleWebhook requires webhook-signature header and any JSON object with a string type", () => {
    const adapter = new WhopAdapter();
    const saleBody = JSON.stringify({ type: "payment.succeeded", data: {} });
    expect(adapter.canHandleWebhook({ "webhook-signature": "v1,abc" }, saleBody)).toBe(true);
    expect(adapter.canHandleWebhook({}, saleBody)).toBe(false);
    expect(adapter.canHandleWebhook({ "webhook-signature": ["v1,a", "v1,b"] }, saleBody)).toBe(false);
    expect(adapter.canHandleWebhook({ "webhook-signature": "v1,abc" }, JSON.stringify({ type: "order.paid", data: {} }))).toBe(true);
    // Refund notices come from the registry (refund_events) and are claimed so they are recorded, never ignored.
    const refundBody = JSON.stringify({ type: "refund.created", data: {} });
    expect(adapter.canHandleWebhook({ "webhook-signature": "v1,abc" }, refundBody)).toBe(true);
    expect(adapter.canHandleWebhook({ "webhook-signature": "v1,abc" }, JSON.stringify({ type: "refund.updated", data: {} }))).toBe(true);
    expect(adapter.canHandleWebhook({ "webhook-signature": "v1,abc" }, "{}")).toBe(false);
    expect(adapter.canHandleWebhook({ "webhook-signature": "v1,abc" }, "{bad json")).toBe(false);
  });

  it("a verified refund event is refused with 422 for manual review and never becomes a sale", async () => {
    const { raw, headers } = signed({ type: "refund.created", data: { id: "pay_refund_001", payment_id: "pay_native_001" } });
    const res = await new WhopAdapter().parseAndValidateWebhook(headers, raw);
    expect(res.isValid).toBe(false);
    if (res.isValid) throw new Error("expected a refusal");
    expect(res.httpStatus).toBe(422);
    expect(res.error).toContain("recorded for manual review");
    expect(res.reported).toBe(true);
  });

  it.each([
    ["dated API: payment_id and a Money object", { status: "succeeded", payment_id: "pay_a", amount: { amount: "9.00", currency: "usd" } }, { saleId: "pay_a", refunded: { amount: 9, currency: "usd" } }],
    ["legacy API: nested payment and a number", { status: "succeeded", payment: { id: "pay_b" }, currency: "usd", amount: 9 }, { saleId: "pay_b", refunded: { amount: 9, currency: "usd" } }],
    ["another currency", { status: "succeeded", payment_id: "pay_c", amount: { amount: "8.00", currency: "eur" } }, { saleId: "pay_c", refunded: { amount: 8, currency: "eur" } }],
    ["the refund id and the amount in the buyer's currency", { id: "rf_1", status: "succeeded", payment_id: "pay_i", amount: { amount: "10.60", currency: "usd" }, original_amount: { amount: "10.00", currency: "eur" } }, { saleId: "pay_i", refundId: "rf_1", refunded: { amount: 10.6, currency: "usd", original: { amount: 10, currency: "eur" } } }],
    ["no settled amount: the amount the processor moved", { id: "rf_2", status: "succeeded", payment_id: "pay_j", amount: null, original_amount: { amount: "10.00", currency: "eur" } }, { saleId: "pay_j", refundId: "rf_2", refunded: { amount: 10, currency: "eur", original: { amount: 10, currency: "eur" } } }],
    ["a padded currency", { status: "succeeded", payment_id: "pay_k", amount: { amount: "9.00", currency: " usd " } }, { saleId: "pay_k", refunded: { amount: 9, currency: "usd" } }],
    ["a negative amount stays absent", { status: "succeeded", payment_id: "pay_l", amount: { amount: "-9.00", currency: "usd" } }, { saleId: "pay_l" }],
    ["a negative legacy amount stays absent", { status: "succeeded", payment_id: "pay_m", currency: "usd", amount: -9 }, { saleId: "pay_m" }],
    ["an exponent is not money", { status: "succeeded", payment_id: "pay_n", amount: { amount: "9e2", currency: "usd" } }, { saleId: "pay_n" }],
    ["an amount finer than the stored total stays absent", { status: "succeeded", payment_id: "pay_o", currency: "usd", amount: 8.9996 }, { saleId: "pay_o" }],
    ["an amount a hair below a thousandth is not rounded", { status: "succeeded", payment_id: "pay_r", currency: "usd", amount: 4.9999999999 }, { saleId: "pay_r" }],
    ["three decimals are kept", { status: "succeeded", payment_id: "pay_s", currency: "kwd", amount: 4.123 }, { saleId: "pay_s", refunded: { amount: 4.123, currency: "kwd" } }],
    ["a null payment_id falls back to the nested payment", { id: null, status: "succeeded", payment_id: null, payment: { id: "pay_p" }, currency: "usd", amount: 9 }, { saleId: "pay_p", refunded: { amount: 9, currency: "usd" } }],
    ["a malformed amount does not hide the sale", { status: "succeeded", payment_id: "pay_q", amount: { amount: "9.00" }, original_amount: "9.00" }, { saleId: "pay_q" }],
    ["an unreadable amount stays absent", { status: "succeeded", payment_id: "pay_g", amount: { amount: "n/a", currency: "usd" } }, { saleId: "pay_g" }],
    ["an amount with no currency stays absent", { status: "succeeded", payment_id: "pay_h", amount: 9 }, { saleId: "pay_h" }],
    ["pending: money not returned yet", { status: "pending", payment_id: "pay_d" }, undefined],
    ["failed", { status: "failed", payment_id: "pay_e" }, undefined],
    ["no payment named", { status: "succeeded" }, undefined],
  ])("names the refunded sale of a verified refund only when it is settled (%s)", async (_name, data, want) => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { raw, headers } = signed({ type: "refund.updated", data });
    const res = await new WhopAdapter().parseAndValidateWebhook(headers, raw);
    expect(res).toMatchObject({ isValid: false, httpStatus: 422 });
    expect((res as { refund?: unknown }).refund).toEqual(want);
  });

  it("names no refunded sale for an unverified refund notice", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { raw, headers } = signed({ type: "refund.created", data: { status: "succeeded", payment_id: "pay_f" } });
    const res = await new WhopAdapter().parseAndValidateWebhook({ ...headers, "webhook-signature": "v1,AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=" }, raw);
    expect(res).toMatchObject({ isValid: false, httpStatus: 401 });
    expect(res).not.toHaveProperty("refund");
  });

  describe("a notice about a dispute or a complaint case", () => {
    it("the committed rows are what PICT makes of the model", () => {
      const file = (name: string) => fileURLToPath(new URL(`../../../../docs/testing/pairwise/${name}`, import.meta.url));
      const made = execFileSync("/usr/local/bin/pict", [file("whop_dispute_notice.model.txt"), `/e:${file("whop_dispute_notice.seed.tsv")}`], { encoding: "utf8" });
      expect(readFileSync(file("whop_dispute_notice.rows.tsv"), "utf8").replaceAll("\r", "")).toBe(made.replaceAll("\r", ""));
    });

    type DisputeRow = Record<"event" | "status" | "payment" | "amount" | "due", string>;
    const [head, ...lines] = readFileSync(new URL("../../../../docs/testing/pairwise/whop_dispute_notice.rows.tsv", import.meta.url), "utf8").trim().split(/\r?\n/).map((line) => line.split("\t"));
    const rows = lines.map((cells) => Object.fromEntries(head.map((name, i) => [name, cells[i]])) as DisputeRow);
    const send = async (eventName: string, data: Record<string, unknown>) => {
      const { raw, headers } = signed({ type: eventName, data });
      return (await new WhopAdapter().parseAndValidateWebhook(headers, raw)) as { isValid: boolean; httpStatus?: number; refund?: unknown };
    };
    const reported = () => reportFaultMock.mock.calls as unknown as Array<[Error, unknown]>;

    it.each(rows)("$event, status $status, payment $payment, amount $amount, due $due", async (row) => {
      const res = await send(row.event, {
        id: "dspt_1",
        ...(row.status === "absent" ? {} : { status: row.status }),
        ...(row.payment === "payment_id" ? { payment_id: "pay_1" } : row.payment === "nested" ? { payment: { id: "pay_1" } } : {}),
        ...(row.amount === "absent" ? {} : { amount: row.amount === "whole" ? 10.26 : "a lot", currency: "usd" }),
        ...(row.due === "absent" ? {} : { [row.due]: "2027-01-03T00:00:00Z" }),
        buyer: { email: "buyer@example.test", name: "Someone" },
      });
      expect(res).toMatchObject({ isValid: false, httpStatus: 422, reported: true });
      const over = row.event.startsWith("dispute.") && ["lost", "prevented"].includes(row.status) && row.payment !== "absent";
      expect(res.refund).toEqual(over ? { saleId: "pay_1", disputeId: "dspt_1", ...(row.amount === "whole" ? { refunded: { amount: 10.26, currency: "usd" } } : {}) } : undefined);

      expect(reported()).toHaveLength(1);
      const [error, context] = reported()[0];
      expect(context).toEqual({ area: "whop.dispute", level: "error", tags: { path: row.event } });
      expect(error.message).toContain(`${row.event} dspt_1, sale ${row.payment === "absent" ? "not named" : "pay_1"}`);
      expect(error.message.includes("answer by 2027-01-03T00:00:00Z")).toBe(row.due !== "absent");
      expect(error.message).not.toMatch(/buyer@|Someone/);
    });

    it("says who paid when a case is decided, and never books it: Whop may have paid the buyer itself", async () => {
      const res = await send("resolution_center_case.decided", { id: "reso_1", status: "closed", outcome: "customer_won", refund: "platform", payment: { id: "pay_1" }, amount: 9, currency: "usd" });
      expect(res.refund).toBeUndefined();
      expect(reported()[0][0].message).toBe("Whop needs a look: resolution_center_case.decided reso_1, sale pay_1, status closed, outcome customer_won, refund by platform, 9 USD");
    });

    it.each([
      [true, "only an inquiry"],
      ["true", "inquiry mark unreadable, sale not ended"],
      [0, "inquiry mark unreadable, sale not ended"],
      [null, "inquiry mark unreadable, sale not ended"],
    ])("an inquiry never ends a sale, whatever its status, nor does a mark that cannot be read, and the person is told: %j", async (inquiry, told) => {
      expect((await send("dispute.updated", { id: "dspt_1", status: "lost", inquiry, payment: { id: "pay_1" }, amount: 9, currency: "usd" })).refund).toBeUndefined();
      expect(reported()[0][0].message).toContain(told);
    });

    it("says when Whop has refunded an alerted payment, and reads the older name of the last day", async () => {
      await send("dispute_alert.created", { id: "dspa_1", payment_id: "pay_1", auto_refunded: true });
      await send("resolution_center_case.created", { id: "reso_1", payment: { id: "pay_1" }, due_date: "2027-01-03" });
      expect(reported().map(([error]) => error.message)).toEqual([
        "Whop needs a look: dispute_alert.created dspa_1, sale pay_1, already refunded by Whop",
        "Whop needs a look: resolution_center_case.created reso_1, sale pay_1, answer by 2027-01-03",
      ]);
    });

    it("an unreadable notice is still kept and reported", async () => {
      expect(await send("dispute.updated", [] as never)).toMatchObject({ isValid: false, httpStatus: 422 });
      expect(reported()[0][0].message).toBe("Whop needs a look: dispute.updated without id, sale not named");
    });

    it("an unverified lost dispute ends nothing", async () => {
      vi.spyOn(console, "warn").mockImplementation(() => {});
      const { raw, headers } = signed({ type: "dispute.updated", data: { id: "dspt_1", status: "lost", payment: { id: "pay_1" } } });
      const res = await new WhopAdapter().parseAndValidateWebhook({ ...headers, "webhook-signature": "v1,AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=" }, raw);
      expect(res).toMatchObject({ isValid: false, httpStatus: 401 });
      expect(res).not.toHaveProperty("refund");
    });
  });

  it("reports an invalid JSON body as a warning on the invalid_json path and still returns 400", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const raw = "{not json";
    const { headers } = signed(raw);
    const res = await new WhopAdapter().parseAndValidateWebhook(headers, raw);
    expect(res).toMatchObject({ isValid: false, httpStatus: 400, error: "Schema validation failed: body is not valid JSON" });
    // Sentry gets the fixed diagnostic, never the parser message (V8 quotes a slice of the body in it).
    expect(reportFaultMock).toHaveBeenCalledWith(expect.any(Error), {
      area: "whop.adapter",
      level: "warning",
      tags: { path: "invalid_json" },
    });
    const [reported] = reportFaultMock.mock.calls[0] as [Error];
    expect(reported.message).toBe("invalid_webhook_json");
    expect(reported).not.toBeInstanceOf(SyntaxError);
  });

  const MONEY = { amount: "9.72", currency: "usd" };
  it.each<[string, Record<string, unknown> | null, string, string, string]>([
    ["a settled refund", { id: "rf_1", status: "succeeded", payment_id: "pay_1", amount: MONEY }, "warning", "refund_manual_review", "refund.updated rf_1, sale pay_1, status succeeded, 9.72 USD"],
    ["the older shape", { id: "rf_1", status: "succeeded", payment: { id: "pay_1" }, amount: 9.72, currency: "usd" }, "warning", "refund_manual_review", "refund.updated rf_1, sale pay_1, status succeeded, 9.72 USD"],
    ["a settled refund without an amount", { id: "rf_1", status: "succeeded", payment_id: "pay_1" }, "warning", "refund_manual_review", "refund.updated rf_1, sale pay_1, status succeeded"],
    ["a refund that is not settled", { id: "rf_1", status: "pending", payment_id: "pay_1", amount: MONEY }, "warning", "refund_manual_review", "refund.updated rf_1, sale pay_1, status pending, 9.72 USD, nothing was changed"],
    ["a refund that failed", { id: "rf_1", status: "failed", payment_id: "pay_1", amount: 9.72, currency: "usd" }, "warning", "refund_manual_review", "refund.updated rf_1, sale pay_1, status failed, 9.72 USD, nothing was changed"],
    ["money back for a sale that is not named", { id: "rf_1", status: "succeeded", amount: MONEY }, "error", "refund_without_sale", "refund.updated rf_1, sale not named, status succeeded, 9.72 USD, the sale has to be found by hand"],
    ["a notice without a status", { id: "rf_1", payment_id: "pay_1", amount: MONEY }, "error", "refund_unreadable", "refund.updated rf_1, sale pay_1, 9.72 USD, the status cannot be read, nothing was changed"],
    ["an empty status", { id: "rf_1", status: "", payment_id: "pay_1", amount: MONEY }, "error", "refund_unreadable", "refund.updated rf_1, sale pay_1, 9.72 USD, the status cannot be read, nothing was changed"],
    ["a blank status", { id: "rf_1", status: "  ", payment_id: "pay_1" }, "error", "refund_unreadable", "refund.updated rf_1, sale pay_1, the status cannot be read, nothing was changed"],
    ["a notice without content", null, "error", "refund_unreadable", "refund.updated, the notice cannot be read, nothing was changed"],
  ])("names the sale, the amount and the state of a verified refund, and answers 422: %s", async (_name, data, level, path, text) => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { raw, headers } = signed({ type: "refund.updated", data });
    const res = await new WhopAdapter().parseAndValidateWebhook(headers, raw);
    expect(res).toMatchObject({ isValid: false, httpStatus: 422 });
    expect(reportFaultMock).toHaveBeenCalledExactlyOnceWith(expect.any(Error), { area: "whop.adapter", level, tags: { path } });
    expect((reportFaultMock.mock.calls[0] as [Error])[0].message).toBe(`Whop refund, held for manual review: ${text}`);
  });

  it("reports a schema failure as a warning on the schema path and still returns 400", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const bad = { ...SALE, data: { ...SALE.data, subtotal: { ...SALE.data.subtotal, amount: 900 } } };
    const { raw, headers } = signed(bad);
    const res = await new WhopAdapter().parseAndValidateWebhook(headers, raw);
    expect(res).toMatchObject({ isValid: false, httpStatus: 400 });
    // Sentry gets a fixed message and the failing field name (a path, never a value).
    const [reported] = reportFaultMock.mock.calls[0] as [Error];
    expect(reported.message).toBe("schema_validation_failed");
    expect(reportFaultMock).toHaveBeenCalledWith(expect.any(Error), {
      area: "whop.adapter",
      level: "warning",
      tags: { path: "schema", field: expect.any(String) },
    });
  });

  // Each configuration fault returns 500 and reports at error level on its own path tag. Removing that reportPaymentFault call fails its test.
  it("reports a missing provider_mode at error on the config_provider_mode path and returns 500", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    providerModeOverride = { active: true, value: undefined };
    const { raw, headers } = signed(SALE);
    const res = await new WhopAdapter().parseAndValidateWebhook(headers, raw);
    expect(res).toMatchObject({ isValid: false, httpStatus: 500 });
    expect(reportFaultMock).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ area: "whop.adapter", level: "error", tags: { path: "config_provider_mode" } }),
    );
  });

  it("the adapter parses a live-mode sale with S3 off: the shared engine gate refuses it, not the adapter", async () => {
    whopSettingPatch = { provider_mode: "live", secret_env: "WHOP_LIVE_WEBHOOK_SECRET" };
    vi.stubEnv("WHOP_LIVE_WEBHOOK_SECRET", SECRET);
    vi.stubEnv("PAYMENTS_LIVE_BOOKING_ENABLED", "");
    const { raw, headers } = signed(SALE);
    const res = await new WhopAdapter().parseAndValidateWebhook(headers, raw);
    expect(res).toMatchObject({ isValid: true, event: { providerMode: "live" } });
  });

  it("reports a missing sale_event at error on the config_sale_event path and returns 500", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    saleEventOverride = { active: true, value: undefined };
    const { raw, headers } = signed(SALE);
    const res = await new WhopAdapter().parseAndValidateWebhook(headers, raw);
    expect(res).toMatchObject({ isValid: false, httpStatus: 500 });
    expect(reportFaultMock).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ area: "whop.adapter", level: "error", tags: { path: "config_sale_event" } }),
    );
  });

  it("a verified refund with a missing sale_event is still refused with 422, not a configuration 500", async () => {
    saleEventOverride = { active: true, value: undefined };
    const { raw, headers } = signed({ type: "refund.created", data: { id: "pay_refund_002", payment_id: "pay_native_002" } });
    const adapter = new WhopAdapter();
    expect(adapter.canHandleWebhook(headers, raw)).toBe(true);
    const res = await adapter.parseAndValidateWebhook(headers, raw);
    expect(res).toMatchObject({ isValid: false, httpStatus: 422 });
  });

  it("an unverified request keeps 401 even while live mode is closed (mode gates run after verification)", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    providerModeOverride = { active: true, value: "live" };
    const { raw, headers } = signed(SALE);
    const res = await new WhopAdapter().parseAndValidateWebhook({ ...headers, "webhook-signature": "v1,AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=" }, raw);
    expect(res).toMatchObject({ isValid: false, httpStatus: 401 });
  });

  it("a verified refund keeps its 422 manual-review answer while live mode is closed", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    providerModeOverride = { active: true, value: "live" };
    const { raw, headers } = signed({ type: "refund.created", data: { id: "pay_refund_003", payment_id: "pay_native_003" } });
    const res = await new WhopAdapter().parseAndValidateWebhook(headers, raw);
    expect(res).toMatchObject({ isValid: false, httpStatus: 422 });
  });

  it("claims a sale delivery when sale_event is missing without reporting before authentication (one event, from the parse)", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    saleEventOverride = { active: true, value: undefined };
    const { raw, headers } = signed(SALE);
    const adapter = new WhopAdapter();
    expect(adapter.canHandleWebhook(headers, raw)).toBe(true);
    expect(reportFaultMock).not.toHaveBeenCalled();
    const res = await adapter.parseAndValidateWebhook(headers, raw);
    expect(res).toMatchObject({ isValid: false, httpStatus: 500, reported: true });
    expect(reportFaultMock).toHaveBeenCalledTimes(1);
    expect(reportFaultMock).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ area: "whop.adapter", level: "error", tags: { path: "config_sale_event" } }),
    );
  });

  it("marks a refusal it already reported, and leaves a bad signature to the route's deduped reporting", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const bad = { ...SALE, data: { ...SALE.data, subtotal: { ...SALE.data.subtotal, amount: 900 } } };
    const signedBad = signed(bad);
    await expect(new WhopAdapter().parseAndValidateWebhook(signedBad.headers, signedBad.raw)).resolves.toMatchObject({ isValid: false, reported: true });
    const { raw, headers } = signed(SALE);
    const tampered = await new WhopAdapter().parseAndValidateWebhook(headers, raw.replace("pay_", "pax_"));
    expect(tampered).toMatchObject({ isValid: false, httpStatus: 401 });
    expect(tampered).not.toHaveProperty("reported");
  });

  it("declines an invalid claim body without calling reportPaymentFault pre-auth", () => {
    const { headers } = signed(SALE);
    expect(new WhopAdapter().canHandleWebhook(headers, "{not json")).toBe(false);
    expect(reportFaultMock).not.toHaveBeenCalled();
  });

  it("reports a missing secret_env at error on the config_secret_env path and returns 500", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    whopSettingPatch = { secret_env: undefined };
    const { raw, headers } = signed(SALE);
    const res = await new WhopAdapter().parseAndValidateWebhook(headers, raw);
    expect(res).toMatchObject({ isValid: false, httpStatus: 500 });
    expect(reportFaultMock).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ area: "whop.adapter", level: "error", tags: { path: "config_secret_env" } }),
    );
  });

  it("reports an empty webhook secret at error on the config_secret_missing path and returns 500", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.stubEnv("WHOP_SANDBOX_WEBHOOK_SECRET", "");
    const { raw, headers } = signed(SALE);
    const res = await new WhopAdapter().parseAndValidateWebhook(headers, raw);
    expect(res).toMatchObject({ isValid: false, httpStatus: 500, error: "provider not configured: missing WHOP_SANDBOX_WEBHOOK_SECRET" });
    expect(reportFaultMock).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ area: "whop.adapter", level: "error", tags: { path: "config_secret_missing" } }),
    );
  });

  it("reports a closed USD currency gate at error on the config_usd_gate path and returns 500", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    usdGateClosed = true;
    const { raw, headers } = signed(SALE);
    const res = await new WhopAdapter().parseAndValidateWebhook(headers, raw);
    expect(res).toMatchObject({ isValid: false, httpStatus: 500, error: "USD not allowed by the currency gate" });
    expect(reportFaultMock).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ area: "whop.adapter", level: "error", tags: { path: "config_usd_gate" } }),
    );
  });

  it("createCheckout returns empty checkoutUrl for whop", async () => {
    const out = await new WhopAdapter().createCheckout({
      productId: "prod_1",
      userId: "user_1",
      buyerEmail: "buyer@example.com",
      successUrl: "https://expanpress.com/thanks",
    });
    expect(out).toEqual({ checkoutUrl: "", providerName: "whop" });
  });
});
