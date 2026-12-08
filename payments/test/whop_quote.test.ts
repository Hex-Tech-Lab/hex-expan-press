// Exact-rate lookup from the Whop payment quote. The retrieve call is stubbed; no network.
import { describe, it, expect, vi } from "vitest";
import type { SaleEvent } from "../src/provider.ts";
import { applyExactRate, exactRateFromQuote, type QuoteRate } from "../src/providers/whop_quote.ts";

const quoteFor = (overrides: Partial<QuoteRate> = {}): QuoteRate => ({
  id: "pq_test_1",
  base_currency: "usd",
  currency: "egp",
  exchange_rate: "55.08968",
  ...overrides,
});

const retrieving = (quote: QuoteRate) => async () => quote;

const sale = (snapshot: Record<string, string | number | boolean | null>): SaleEvent => ({
  sale_id: "pay_test_egp_001",
  provider: "whop",
  product_id: "prod_test_001",
  amount_usd: 9,
  currency: "USD",
  ts: "2026-12-03T14:34:30.076Z",
  email_hash: "a".repeat(64),
  buyer_email: "buyer@example.com",
  sale_snapshot: snapshot,
});

const DERIVED = {
  presentment_currency: "EGP",
  fx_rate_presentment_per_usd: 55.0897,
  fx_rate_low: 55.062347,
  fx_rate_high: 55.117017,
  fx_rate_source: "derived from two rounded amounts",
};

describe("exactRateFromQuote", () => {
  it("reads the exact exchange_rate string and keeps every digit", async () => {
    const out = await exactRateFromQuote("pq_test_1", retrieving(quoteFor()));
    expect(out).toEqual({ ok: true, rate: 55.08968, exact: "55.08968", currency: "EGP" });
  });

  it("accepts a USD quote with no conversion as rate 1", async () => {
    const out = await exactRateFromQuote("pq_test_1", retrieving(quoteFor({ currency: "usd", exchange_rate: null })));
    expect(out).toEqual({ ok: true, rate: 1, exact: "1", currency: "USD" });
  });

  it("refuses a quote whose base currency is not USD rather than guessing", async () => {
    const out = await exactRateFromQuote("pq_test_1", retrieving(quoteFor({ base_currency: "eur" })));
    expect(out).toEqual({ ok: false, reason: "quote base currency is EUR, not USD" });
  });

  it("refuses a converted quote that carries no exchange_rate", async () => {
    const out = await exactRateFromQuote("pq_test_1", retrieving(quoteFor({ exchange_rate: null })));
    expect(out).toEqual({ ok: false, reason: "quote converted to EGP but carries no exchange_rate" });
  });

  it.each(["abc", "5.4e1", "-3.2", "0", ""])("refuses a malformed exchange_rate %j", async (bad) => {
    const out = await exactRateFromQuote("pq_test_1", retrieving(quoteFor({ exchange_rate: bad })));
    expect(out.ok).toBe(false);
  });

  it("refuses a quote that is not the one asked for", async () => {
    const out = await exactRateFromQuote("pq_other", retrieving(quoteFor()));
    expect(out).toEqual({ ok: false, reason: "quote lookup returned a different quote id" });
  });

  it("turns a failed lookup into a refusal that names the error, without throwing", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const err = new Error("no such quote");
      err.name = "NotFoundError";
      const out = await exactRateFromQuote("pq_test_1", async () => {
        throw err;
      });
      expect(out).toEqual({ ok: false, reason: "quote lookup failed: NotFoundError" });
    } finally {
      errSpy.mockRestore();
    }
  });

  it("logs the failure reason with [whop-quote] prefix on lookup error without changing refusal shape", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const err = new Error("upstream 503");
      err.name = "ServiceUnavailableError";
      const out = await exactRateFromQuote("pq_test_1", async () => {
        throw err;
      });
      expect(out).toEqual({ ok: false, reason: "quote lookup failed: ServiceUnavailableError" });
      expect(errSpy).toHaveBeenCalledTimes(1);
      const [prefix, detail] = errSpy.mock.calls[0] ?? [];
      expect(String(prefix)).toContain("[whop-quote]");
      expect(String(prefix)).toContain("ServiceUnavailableError");
      expect(String(detail)).toContain("upstream 503");
    } finally {
      errSpy.mockRestore();
    }
  });

  it("refuses cleanly without throwing when quote fields are missing or non-string", async () => {
    const nonObject = await exactRateFromQuote("pq_test_1", async () => null as unknown as QuoteRate);
    expect(nonObject.ok).toBe(false);

    const missingBase = await exactRateFromQuote(
      "pq_test_1",
      retrieving(quoteFor({ base_currency: undefined as unknown as string })),
    );
    expect(missingBase.ok).toBe(false);

    const nonStringCurrency = await exactRateFromQuote(
      "pq_test_1",
      retrieving(quoteFor({ currency: 840 as unknown as string })),
    );
    expect(nonStringCurrency.ok).toBe(false);
  });

  it("refuses a non-finite or non-string exchange_rate without coercing", async () => {
    const overflow = await exactRateFromQuote(
      "pq_test_1",
      retrieving(quoteFor({ exchange_rate: "9".repeat(400) })),
    );
    expect(overflow.ok).toBe(false);

    const numeric = await exactRateFromQuote(
      "pq_test_1",
      retrieving(quoteFor({ exchange_rate: 55.08 as unknown as string })),
    );
    expect(numeric.ok).toBe(false);
  });
});

describe("applyExactRate", () => {
  it("replaces the interval with the exact rate when the quote matches the presentment currency", async () => {
    const outcome = await exactRateFromQuote("pq_test_1", retrieving(quoteFor()));
    const merged = applyExactRate(sale(DERIVED), "pq_test_1", outcome);
    expect(merged.sale_snapshot).toMatchObject({
      fx_rate_presentment_per_usd: 55.0897,
      fx_rate_low: 55.08968,
      fx_rate_high: 55.08968,
      fx_rate_exact: "55.08968",
      fx_rate_source: "whop payment quote pq_test_1: exchange_rate, exact, fixed until expires_at",
    });
  });

  it("keeps the interval and records the reason when the quote currency differs from the presentment", async () => {
    const outcome = await exactRateFromQuote("pq_test_1", retrieving(quoteFor({ currency: "gbp" })));
    const merged = applyExactRate(sale(DERIVED), "pq_test_1", outcome);
    expect(merged.sale_snapshot).toMatchObject({ fx_rate_low: 55.062347, fx_rate_high: 55.117017 });
    expect(merged.sale_snapshot?.fx_rate_exact).toBeUndefined();
    expect(String(merged.sale_snapshot?.fx_rate_source)).toContain("quote not used: quote currency GBP differs from presentment EGP");
  });

  it("keeps the interval and appends the refusal reason when the lookup fails", () => {
    const merged = applyExactRate(sale(DERIVED), "pq_test_1", { ok: false, reason: "quote lookup failed: NotFoundError" });
    expect(merged.sale_snapshot).toMatchObject({ fx_rate_presentment_per_usd: 55.0897, fx_rate_low: 55.062347 });
    expect(String(merged.sale_snapshot?.fx_rate_source)).toMatch(/derived from two rounded amounts; quote not used: quote lookup failed: NotFoundError$/);
  });
});
