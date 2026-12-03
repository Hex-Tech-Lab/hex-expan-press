// Exact exchange rate from the Whop payment quote a sale charged (Payment.quote_id, SDK types/PaymentQuote.d.ts).
// PaymentQuote.exchange_rate is a decimal string: units of `currency` per one unit of `base_currency`, fixed until
// expires_at, and the rate the payment is charged at. Null when nothing was converted.
//
// Only quote-charged payments have a quote_id. Otherwise the adapter's interval (whop.ts) is the record.
// The lookup is injected so the adapter stays free of network calls; the webhook route supplies the SDK call.
import { rate4, type SaleEvent } from "../provider.ts";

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
  let quote: QuoteRate;
  try {
    quote = await retrieve(quoteId);
  } catch (err) {
    return { ok: false, reason: `quote lookup failed: ${err instanceof Error ? err.name : "unknown error"}` };
  }
  if (quote.id !== quoteId) return { ok: false, reason: "quote lookup returned a different quote id" };
  const base = quote.base_currency.toUpperCase();
  const currency = quote.currency.toUpperCase();
  if (base !== "USD") return { ok: false, reason: `quote base currency is ${base}, not USD` };
  if (quote.exchange_rate === null) {
    return currency === "USD"
      ? { ok: true, rate: 1, exact: "1", currency }
      : { ok: false, reason: `quote converted to ${currency} but carries no exchange_rate` };
  }
  if (!DECIMAL.test(quote.exchange_rate) || Number(quote.exchange_rate) <= 0) {
    return { ok: false, reason: "quote exchange_rate is not a positive decimal string" };
  }
  return { ok: true, rate: Number(quote.exchange_rate), exact: quote.exchange_rate, currency };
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
