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

/** A validation refusal: reported through reportPaymentFault at warning level, then returned as the same ok:false value. */
function refused(reason: string, quoteId: string): QuoteOutcome {
  reportPaymentFault(new Error(reason), { area: "whop.quote", level: "warning", tags: { path: "quote_refused" }, extra: { quoteId } });
  return { ok: false, reason };
}

/**
 * Reads the exact rate from the quote. Refuses anything that is not a USD-based rate, rather than guessing.
 * Validation refusals are reported through reportPaymentFault at warning level.
 */
export async function exactRateFromQuote(quoteId: string, retrieve: RetrieveQuote): Promise<QuoteOutcome> {
  if (typeof quoteId !== "string" || quoteId === "") {
    return refused("quote id is missing or not a string", quoteId);
  }
  try {
    const quote = await retrieve(quoteId);
    if (!quote || typeof quote !== "object") {
      return refused("quote lookup returned an invalid quote object", quoteId);
    }
    if (typeof quote.id !== "string" || quote.id !== quoteId) {
      return refused("quote lookup returned a different quote id", quoteId);
    }
    if (typeof quote.base_currency !== "string" || quote.base_currency.trim() === "") {
      return refused("quote base_currency is missing or not a string", quoteId);
    }
    if (typeof quote.currency !== "string" || quote.currency.trim() === "") {
      return refused("quote currency is missing or not a string", quoteId);
    }
    const base = quote.base_currency.trim().toUpperCase();
    const currency = quote.currency.trim().toUpperCase();
    if (base !== "USD") return refused(`quote base currency is ${base}, not USD`, quoteId);
    if (quote.exchange_rate === null) {
      return currency === "USD"
        ? { ok: true, rate: 1, exact: "1", currency }
        : refused(`quote converted to ${currency} but carries no exchange_rate`, quoteId);
    }
    if (typeof quote.exchange_rate !== "string" || !DECIMAL.test(quote.exchange_rate)) {
      return refused("quote exchange_rate is not a positive decimal string", quoteId);
    }
    // DECIMAL has already matched a non-empty string, so Number() cannot return NaN here; the finite check stays as a guard.
    const rate = Number(quote.exchange_rate);
    if (!Number.isFinite(rate) || rate <= 0) {
      return refused("quote exchange_rate is not a positive finite number", quoteId);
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
 * On refusal the sale keeps its interval, and the source records why the quote was not used.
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
