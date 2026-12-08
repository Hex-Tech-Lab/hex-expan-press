// Exact exchange rate from the Whop payment quote a sale charged (Payment.quote_id, SDK types/PaymentQuote.d.ts).
// PaymentQuote.exchange_rate is a decimal string: units of `currency` per one unit of `base_currency`, fixed until
// expires_at, and the rate the payment is charged at. Null when nothing was converted.
//
// Only quote-charged payments have a quote_id. Otherwise the derived interval is the record.
// This is a standalone legacy-shape helper, exercised by payments/test/ and not wired into the webhook route. The live
// path is WhopAdapter (src/adapters/payments/whop.adapter.ts), which calls client.paymentQuotes.retrieve itself.
// The lookup is injected here so this helper stays free of network calls.
import { rate4, type SaleEvent } from "../provider.ts";
import { reportPaymentFault } from "../fault_reporter.ts";

export interface QuoteRate {
  id: string;
  base_currency: string;
  currency: string;
  exchange_rate: string | null;
}

export type RetrieveQuote = (quoteId: string) => Promise<QuoteRate>;

export type QuoteOutcome =
  | { ok: true; rate: number; exact: string; currency: string }
  | { ok: false; reason: string };

const DECIMAL = /^\d+(\.\d+)?$/;

/** Reads the exact rate from the quote. Refuses anything that is not a USD-based rate, rather than guessing. */
export async function exactRateFromQuote(quoteId: string, retrieve: RetrieveQuote): Promise<QuoteOutcome> {
  if (typeof quoteId !== "string" || quoteId === "") {
    return { ok: false, reason: "quote id is missing or not a string" };
  }
  try {
    const quote = await retrieve(quoteId);
    if (!quote || typeof quote !== "object") {
      return { ok: false, reason: "quote lookup returned an invalid quote object" };
    }
    if (typeof quote.id !== "string" || quote.id !== quoteId) {
      return { ok: false, reason: "quote lookup returned a different quote id" };
    }
    if (typeof quote.base_currency !== "string" || quote.base_currency.trim() === "") {
      return { ok: false, reason: "quote base_currency is missing or not a string" };
    }
    if (typeof quote.currency !== "string" || quote.currency.trim() === "") {
      return { ok: false, reason: "quote currency is missing or not a string" };
    }
    const base = quote.base_currency.trim().toUpperCase();
    const currency = quote.currency.trim().toUpperCase();
    if (base !== "USD") return { ok: false, reason: `quote base currency is ${base}, not USD` };
    if (quote.exchange_rate === null) {
      return currency === "USD"
        ? { ok: true, rate: 1, exact: "1", currency }
        : { ok: false, reason: `quote converted to ${currency} but carries no exchange_rate` };
    }
    if (typeof quote.exchange_rate !== "string" || !DECIMAL.test(quote.exchange_rate)) {
      return { ok: false, reason: "quote exchange_rate is not a positive decimal string" };
    }
    // Refuse null, undefined and the empty string before parsing, so no silent 0 or NaN can come from Number().
    const rawRate: unknown = quote.exchange_rate;
    if (rawRate === null || rawRate === undefined || rawRate === "") {
      return { ok: false, reason: "quote exchange_rate is not a positive finite number" };
    }
    const rate = Number(rawRate);
    if (!Number.isFinite(rate) || rate <= 0) {
      return { ok: false, reason: "quote exchange_rate is not a positive finite number" };
    }
    return { ok: true, rate, exact: quote.exchange_rate, currency };
  } catch (err) {
    const reason = `quote lookup failed: ${err instanceof Error ? err.name : "unknown error"}`;
    reportPaymentFault(err, { area: "whop.quote", extra: { quoteId } });
    return { ok: false, reason };
  }
}

/**
 * Replaces the derived interval with the exact rate when the quote agrees with the sale's presentment currency.
 * On refusal the sale keeps its interval, and the source records why the quote was not used. The caller logs refusals.
 */
export function applyExactRate(sale: SaleEvent, quoteId: string, outcome: QuoteOutcome): SaleEvent {
  const snapshot = sale.sale_snapshot ?? {};
  const presentmentCurrency = typeof snapshot.presentment_currency === "string" ? snapshot.presentment_currency : null;
  if (!outcome.ok) {
    return {
      ...sale,
      sale_snapshot: { ...snapshot, fx_rate_source: `${String(snapshot.fx_rate_source ?? "")}; quote not used: ${outcome.reason}` },
    };
  }
  if (presentmentCurrency !== null && outcome.currency !== presentmentCurrency) {
    return {
      ...sale,
      sale_snapshot: {
        ...snapshot,
        fx_rate_source: `${String(snapshot.fx_rate_source ?? "")}; quote not used: quote currency ${outcome.currency} differs from presentment ${presentmentCurrency}`,
      },
    };
  }
  return {
    ...sale,
    sale_snapshot: {
      ...snapshot,
      fx_rate_presentment_per_usd: rate4(outcome.rate),
      fx_rate_low: outcome.rate,
      fx_rate_high: outcome.rate,
      fx_rate_exact: outcome.exact,
      fx_rate_source: `whop payment quote ${quoteId}: exchange_rate, exact, fixed until expires_at`,
    },
  };
}
