/**
 * whop.adapter.ts — Native Whop payment provider adapter (PaymentProviderPort)
 *
 * PLAN:
 * 1. House pattern (per paddle.adapter.ts & polar.adapter.ts): Zod schema as SSOT for the verified
 *    payload, integer cents on SaleCompletedEvent.totalCents, SHA-256 hashed buyer email (plus transient
 *    buyerEmail for receipt delivery), ISO-8601 UTC timestamps, and throw-free error handling returning
 *    WebhookParseFailure with appropriate httpStatus.
 * 2. Signature verification: delegate Standard Webhooks verification (webhook-id, webhook-timestamp,
 *    webhook-signature) to unwrapWebhook from @whop/sdk/helpers using the registry's secret_env
 *    (WHOP_SANDBOX_WEBHOOK_SECRET), passing single string headers and verbatim ws_ secret.
 * 3. Exact FX rate: when data.quote_id is present on a verified sale, await client.paymentQuotes.retrieve({ id })
 *    via @whop/sdk WhopClient. On success (USD base_currency and matching presentment currency), record
 *    fx_rate_exact and collapse the interval to that exact rate; on any lookup or validation failure,
 *    log with console.error, keep the derived interval, record the reason in saleSnapshot.fx_rate_source,
 *    and never refuse the sale.
 * 4. Provider mode: resolve providerMode from paymentProviderSetting("whop").provider_mode, failing closed
 *    (500) if missing/unknown, and refusing "sandbox" on any production runtime (isNonProductionRuntime, the same rule checkout uses).
 * 5. Money normalization: parse Whop Money.amount decimal strings with a strict decimal parser (no floats)
 *    to integer cents. Refuse non-string amounts, negative amounts, or >2 decimals for settlement USD.
 *    Require USD settlement for subtotal and total (and tax_amount / usd_total when present), and check
 *    isAllowedCurrency("USD"). totalCents carries the net pre-tax USD amount: total minus tax_amount, so a discount and inclusive
 *    tax are both removed (Whop remits MoR tax). subtotal_usd keeps the pre-discount subtotal for the snapshot record.
 * 6. Event routing in parseAndValidateWebhook: emit eventType "sale_completed" only for type
 *    "payment.succeeded"; any other string event type logs a line and returns eventType "ignored".
 * 7. canHandleWebhook: verify the registry's signature_header ("webhook-signature") is present as a
 *    non-empty string, then verify the JSON body's top-level type is "payment.succeeded".
 * 8. createCheckout: return { checkoutUrl: "", providerName: "whop" } because checkout URLs come from
 *    product_rails (matching the legacy wrapper contract).
 * 9. API key lookup: read paymentProviderSetting("whop")?.api_key_env ("WHOP_SANDBOX_API_KEY") from
 *    process.env at call time, never logging the key value.
 */
import { WhopClient } from "@whop/sdk";
import { unwrapWebhook, WebhookVerificationError } from "@whop/sdk/helpers";
import { z } from "zod";
import { hashEmail, MAX_MONEY_DECIMALS, NUMERIC_14_4_MAX, rate4 } from "../../../payments/src/provider.ts";
import { GLOBAL, isAllowedCurrency, isNonProductionRuntime, paymentProviderSetting, type PaymentProviderSetting } from "../../../payments/src/settings_registry.ts";
import { budgetLeftAfterReserveMs } from "../../../payments/src/webhook_budget.ts";
import type {
  CheckoutCommand,
  CheckoutResult,
  PaymentProviderPort,
  ProviderMode,
  SaleCompletedEvent,
  WebhookParseResult,
} from "../../domain/payments/payments.port.ts";

const STANDARD_WEBHOOK_HEADERS = ["webhook-id", "webhook-timestamp", "webhook-signature"] as const;
const SALE_EVENT_TYPE = "payment.succeeded";
// Refund events are claimed so they are recorded (quarantined, manual review), never silently ignored. They are not applied
// automatically: a refund is decided by the seller and processed by Whop, and the sale record is changed only by a reviewed step.
const REFUND_EVENT_TYPES: ReadonlySet<string> = new Set(["refund.created", "refund.updated"]);
const STRICT_DECIMAL_RE = /^(\d+)(?:\.(\d+))?$/;

/** Parse a non-negative major-unit decimal string to integer cents without floating-point math. */
export function parseUsdDecimalToCents(raw: unknown): number | undefined {
  if (typeof raw !== "string") return undefined;
  const match = STRICT_DECIMAL_RE.exec(raw);
  if (!match) return undefined;
  const whole = match[1];
  const frac = match[2] ?? "";
  if (frac.length > 2) return undefined;
  const cents = Number(whole + frac.padEnd(2, "0"));
  return Number.isSafeInteger(cents) ? cents : undefined;
}

/** Parse a non-negative major-unit decimal string with bounded fractional precision. */
function parseStrictDecimalNumber(raw: unknown, maxDecimals: number = MAX_MONEY_DECIMALS): number | undefined {
  if (typeof raw !== "string") return undefined;
  const match = STRICT_DECIMAL_RE.exec(raw);
  if (!match) return undefined;
  const frac = match[2] ?? "";
  if (frac.length > maxDecimals) return undefined;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : undefined;
}

/** Subtract two non-negative decimal strings using integer minor units, rounded to 2 decimal places. */
function subtractDecimalsTo2Dp(aStr: string, bStr: string): number | null {
  const aMatch = STRICT_DECIMAL_RE.exec(aStr);
  const bMatch = STRICT_DECIMAL_RE.exec(bStr);
  if (!aMatch || !bMatch) return null;
  const aFrac = aMatch[2] ?? "";
  const bFrac = bMatch[2] ?? "";
  const dp = Math.max(aFrac.length, bFrac.length, 2);
  if (dp > MAX_MONEY_DECIMALS) return null;
  const aUnits = Number(aMatch[1] + aFrac.padEnd(dp, "0"));
  const bUnits = Number(bMatch[1] + bFrac.padEnd(dp, "0"));
  if (!Number.isSafeInteger(aUnits) || !Number.isSafeInteger(bUnits)) return null;
  const diffUnits = aUnits - bUnits;
  if (dp === 2) return diffUnits / 100;
  return Math.round((diffUnits * 100) / 10 ** dp) / 100;
}

// --- SSOT Schemas (Zod) ---
const MinimalWhopEventSchema = z.object({
  type: z.string(),
});

const WhopUsdMoneySchema = z.object({
  amount: z.string().refine((s) => parseUsdDecimalToCents(s) !== undefined, {
    message: "USD Money.amount must be a non-negative decimal string with at most 2 decimals",
  }),
  currency: z.string().refine((c) => c.trim().toUpperCase() === "USD", {
    message: "settlement currency must be USD",
  }),
  decimals: z.unknown().optional(),
  display_decimals: z.unknown().optional(),
});

const WhopPresentmentMoneySchema = z.object({
  amount: z.string().refine((s) => parseStrictDecimalNumber(s, MAX_MONEY_DECIMALS) !== undefined, {
    message: "presentment Money.amount must be a non-negative decimal string",
  }),
  currency: z.string().trim().min(3).max(3),
  decimals: z.unknown().optional(),
  display_decimals: z.unknown().optional(),
});

const WhopPaymentSucceededSchema = z.object({
  type: z.literal(SALE_EVENT_TYPE),
  data: z.object({
    id: z.string().min(1),
    product_id: z.string().min(1),
    customer_email: z
      .string()
      .trim()
      .min(3)
      .refine((s) => s.includes("@"), { message: "customer_email must contain @" }),
    subtotal: WhopUsdMoneySchema,
    total: WhopUsdMoneySchema,
    tax_amount: WhopUsdMoneySchema.nullish(),
    usd_total: WhopUsdMoneySchema.nullish(),
    tax_behavior: z.string().nullish(),
    presentment_total: WhopPresentmentMoneySchema.nullish(),
    presentment_tax_amount: WhopPresentmentMoneySchema.nullish(),
    billing_address: z
      .object({
        country: z.unknown().optional(),
      })
      .passthrough()
      .nullish(),
    paid_at: z.unknown().optional(),
    quote_id: z.string().nullish(),
  }),
});

/** Resolve provider_mode from the settings registry; returns null when missing or unknown (fail closed). */
export function resolveWhopProviderMode(setting: Pick<PaymentProviderSetting, "provider_mode"> | undefined): ProviderMode | null {
  const mode = setting?.provider_mode;
  return mode === "live" || mode === "sandbox" ? mode : null;
}

/** Case-insensitive lookup for a single-value header (repeated array headers are rejected). */
function readSingleHeader(headers: Record<string, string | string[] | undefined>, name: string): string | undefined {
  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === target) {
      return typeof value === "string" ? value : undefined;
    }
  }
  return undefined;
}

/** Copy the three Standard Webhooks headers when present as single strings. */
function standardWebhookHeaders(headers: Record<string, string | string[] | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of STANDARD_WEBHOOK_HEADERS) {
    const value = readSingleHeader(headers, name);
    if (value !== undefined) out[name] = value;
  }
  return out;
}

/** Two-letter uppercase ISO 3166-1 alpha-2 country code, or null when absent, empty, or malformed. */
function normalizeBillingCountry(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const code = raw.trim().toUpperCase();
  return /^[A-Z]{2}$/.test(code) ? code : null;
}

/** Unix seconds from the Standard Webhooks timestamp header. Only plain digits count; anything else is NaN. */
function unixSeconds(raw: string | undefined): number {
  return typeof raw === "string" && /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
}

/** Decimal places a Money object carries (Money.decimals), or undefined when omitted or out of bounds. */
function validMoneyDecimals(raw: unknown): number | undefined {
  return typeof raw === "number" && Number.isInteger(raw) && raw >= 0 && raw <= MAX_MONEY_DECIMALS ? raw : undefined;
}

/**
 * Interval the true presentment-per-USD rate lies in, given each recorded amount is rounded to its own decimals.
 * Widened outward to 6 dp so the recorded interval always contains the true rate. Null when no interval is provable.
 */
function rateBounds(presentment: number, total: number, presentmentDp: number, totalDp: number): { low: number; high: number } | null {
  const halfPresentment = 0.5 * 10 ** -presentmentDp;
  const halfTotal = 0.5 * 10 ** -totalDp;
  // The low end needs a positive presentment after its half unit is removed; a presentment at or below that has no usable low end.
  if (presentment <= 0 || presentment - halfPresentment <= 0 || total - halfTotal <= 0) return null;
  const low = Math.floor(((presentment - halfPresentment) / (total + halfTotal)) * 1e6) / 1e6;
  const high = Math.ceil(((presentment + halfPresentment) / (total - halfTotal)) * 1e6) / 1e6;
  // An interval that overflows the finite range, even after rounding, cannot be recorded. It is absent, not Infinity.
  if (!Number.isFinite(low) || !Number.isFinite(high)) return null;
  return { low, high };
}

interface FxRecord {
  rate: number | null;
  low: number | null;
  high: number | null;
  exact: string | null;
  source: string;
}

function presentmentFx(
  presentment: number | undefined,
  presentmentCurrency: string | null,
  total: number,
  presentmentDp: number | undefined,
  totalDp: number | undefined,
  quoteId: string | null,
): FxRecord {
  if (presentmentCurrency === "USD") {
    return { rate: 1, low: 1, high: 1, exact: null, source: "no conversion: buyer currency is USD" };
  }
  if (presentment === undefined || presentmentCurrency === null) {
    return { rate: null, low: null, high: null, exact: null, source: "not recorded: presentment amount missing from payload" };
  }
  const rate = total > 0 ? presentment / total : null;
  const bounds = presentmentDp !== undefined && totalDp !== undefined ? rateBounds(presentment, total, presentmentDp, totalDp) : null;
  const quoteNote = quoteId ? `; quote ${quoteId} present on payment` : "; no quote on payment, exact rate not stored by Whop";
  if (bounds === null) {
    return {
      rate,
      low: null,
      high: null,
      exact: null,
      source: `derived; rounding bounds not computable from the payload${quoteNote}`,
    };
  }
  return {
    rate,
    low: bounds.low,
    high: bounds.high,
    exact: null,
    source: `derived from two rounded amounts; true rate lies in [fx_rate_low, fx_rate_high]${quoteNote}`,
  };
}

type QuoteOutcome =
  | { ok: true; rate: number; exact: string; currency: string }
  | { ok: false; reason: string };

const POSITIVE_DECIMAL_RE = /^\d+(\.\d+)?$/;

async function fetchExactQuoteRate(
  quoteId: string,
  setting: PaymentProviderSetting | undefined,
  providerMode: ProviderMode,
  deadlineAt: number | undefined,
): Promise<QuoteOutcome> {
  // Both names come from the settings registry. A missing value refuses the lookup rather than falling back to a literal.
  const apiKeyEnv = setting?.api_key_env;
  if (!apiKeyEnv) {
    const reason = "quote lookup skipped: api_key_env is not set in the settings registry";
    console.error(`[whop.adapter] ${reason} quote_id=${quoteId}`);
    return { ok: false, reason };
  }
  const apiKey = process.env[apiKeyEnv];
  if (!apiKey) {
    const reason = `quote lookup skipped: missing ${apiKeyEnv}`;
    console.error(`[whop.adapter] ${reason} quote_id=${quoteId}`);
    return { ok: false, reason };
  }

  const baseUrl = setting?.base_urls?.[providerMode];
  if (!baseUrl) {
    const reason = `quote lookup skipped: base_urls.${providerMode} is not set in the settings registry`;
    console.error(`[whop.adapter] ${reason} quote_id=${quoteId}`);
    return { ok: false, reason };
  }

  try {
    // SDK retries come from the registry (whop_quote_max_retries, default 0): a failed lookup keeps the interval,
    // so a retry would only spend the webhook budget.
    const client = new WhopClient({
      token: apiKey,
      baseUrl,
      timeoutInSeconds: Math.max(1, Math.ceil(GLOBAL.payments.http_timeout_ms / 1000)),
      maxRetries: GLOBAL.payments.whop_quote_max_retries,
    });

    let quote;
    if (deadlineAt !== undefined) {
      // Capped at the registry HTTP timeout and at the budget left after the registry reserve. The reserve keeps the
      // sale's own reads and writes (lock check, lookups, persist) inside the request deadline. Without it a slow quote
      // lookup could starve them, and the webhook would answer 503 on every retry.
      const available = budgetLeftAfterReserveMs(deadlineAt, GLOBAL.payments.whop_quote_budget_reserve_ms);
      const lookupMs = Math.min(available, GLOBAL.payments.whop_quote_timeout_ms, GLOBAL.payments.http_timeout_ms);
      if (lookupMs <= 0) {
        const reason = "quote lookup skipped: webhook budget exhausted";
        console.error(`[whop.adapter] ${reason} quote_id=${quoteId}`);
        return { ok: false, reason };
      }
      quote = await client.paymentQuotes.retrieve({ id: quoteId }, { abortSignal: AbortSignal.timeout(lookupMs) });
    } else {
      // No deadline: the registry quote timeout still bounds the lookup, so the SDK default cannot stretch it.
      quote = await client.paymentQuotes.retrieve({ id: quoteId }, { abortSignal: AbortSignal.timeout(GLOBAL.payments.whop_quote_timeout_ms) });
    }

    if (!quote || typeof quote !== "object") {
      const reason = "quote lookup returned an invalid quote object";
      console.error(`[whop.adapter] ${reason} quote_id=${quoteId}`);
      return { ok: false, reason };
    }
    if (typeof quote.id !== "string" || quote.id !== quoteId) {
      const reason = "quote lookup returned a different quote id";
      console.error(`[whop.adapter] ${reason} requested=${quoteId}`);
      return { ok: false, reason };
    }
    if (typeof quote.base_currency !== "string" || quote.base_currency.trim() === "") {
      const reason = "quote base_currency is missing or not a string";
      console.error(`[whop.adapter] ${reason} quote_id=${quoteId}`);
      return { ok: false, reason };
    }
    if (typeof quote.currency !== "string" || quote.currency.trim() === "") {
      const reason = "quote currency is missing or not a string";
      console.error(`[whop.adapter] ${reason} quote_id=${quoteId}`);
      return { ok: false, reason };
    }

    const base = quote.base_currency.trim().toUpperCase();
    const currency = quote.currency.trim().toUpperCase();
    if (base !== "USD") {
      const reason = `quote base currency is ${base}, not USD`;
      console.error(`[whop.adapter] ${reason} quote_id=${quoteId}`);
      return { ok: false, reason };
    }
    if (quote.exchange_rate === null) {
      if (currency === "USD") {
        return { ok: true, rate: 1, exact: "1", currency };
      }
      const reason = `quote converted to ${currency} but carries no exchange_rate`;
      console.error(`[whop.adapter] ${reason} quote_id=${quoteId}`);
      return { ok: false, reason };
    }
    if (typeof quote.exchange_rate !== "string" || !POSITIVE_DECIMAL_RE.test(quote.exchange_rate)) {
      const reason = "quote exchange_rate is not a positive decimal string";
      console.error(`[whop.adapter] ${reason} quote_id=${quoteId}`);
      return { ok: false, reason };
    }
    const rate = Number(quote.exchange_rate);
    if (!Number.isFinite(rate) || rate <= 0) {
      const reason = "quote exchange_rate is not a positive finite number";
      console.error(`[whop.adapter] ${reason} quote_id=${quoteId}`);
      return { ok: false, reason };
    }
    return { ok: true, rate, exact: quote.exchange_rate, currency };
  } catch (err) {
    const reason = `quote lookup failed: ${err instanceof Error ? err.name : "unknown error"}`;
    console.error(`[whop.adapter] ${reason} quote_id=${quoteId}:`, err instanceof Error ? err.message : err);
    return { ok: false, reason };
  }
}

function applyQuoteToFx(fx: FxRecord, quoteId: string, presentmentCurrency: string | null, outcome: QuoteOutcome): FxRecord {
  if (!outcome.ok) {
    return {
      ...fx,
      source: `${fx.source}; quote not used: ${outcome.reason}`,
    };
  }
  if (presentmentCurrency === null || outcome.currency !== presentmentCurrency) {
    const reason =
      presentmentCurrency === null
        ? "presentment currency not recorded, so the quote currency cannot be checked"
        : `quote currency ${outcome.currency} differs from presentment ${presentmentCurrency}`;
    console.error(`[whop.adapter] quote not used quote_id=${quoteId}: ${reason}`);
    return {
      ...fx,
      source: `${fx.source}; quote not used: ${reason}`,
    };
  }
  return {
    rate: outcome.rate,
    low: outcome.rate,
    high: outcome.rate,
    exact: outcome.exact,
    source: `whop payment quote ${quoteId}: exchange_rate, exact, fixed until expires_at`,
  };
}

export interface WhopAdapterOptions {
  /** Claim refund events. Only the per-provider Whop route sets this. The shared route leaves it off, because Polar uses the
   *  same Standard Webhooks headers and the same refund event names, and a Whop claim there would take Polar's refunds. */
  claimRefunds?: boolean;
}

export class WhopAdapter implements PaymentProviderPort {
  readonly providerName = "whop";

  constructor(private readonly options: WhopAdapterOptions = {}) {}

  canHandleWebhook(headers: Record<string, string | string[] | undefined>, body: string): boolean {
    // The header name comes from the registry only. A missing setting refuses the delivery rather than guessing a header.
    const sigHeaderName = paymentProviderSetting(this.providerName)?.signature_header;
    if (!sigHeaderName) return false;
    const sigHeader = readSingleHeader(headers, sigHeaderName);
    if (!sigHeader || sigHeader.trim() === "") return false;
    if (typeof body !== "string" || body.length === 0) return false;

    try {
      const parsed: unknown = JSON.parse(body);
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return false;
      const type = (parsed as { type?: unknown }).type;
      return typeof type === "string" && (type === SALE_EVENT_TYPE || (this.options.claimRefunds === true && REFUND_EVENT_TYPES.has(type)));
    } catch (err) {
      console.error("[whop-claim] body is not JSON; not claimed by Whop", err instanceof Error ? err.name : "unknown error");
      return false;
    }
  }

  async parseAndValidateWebhook(
    headers: Record<string, string | string[] | undefined>,
    body: string,
    options?: { deadlineAt?: number },
  ): Promise<WebhookParseResult> {
    const setting = paymentProviderSetting(this.providerName);
    const providerMode = resolveWhopProviderMode(setting);
    if (providerMode === null) {
      return {
        isValid: false,
        error: `provider not configured: provider_mode for ${this.providerName} is missing or not live/sandbox in the settings registry`,
        httpStatus: 500,
      };
    }
    if (providerMode === "sandbox" && !isNonProductionRuntime()) {
      return {
        isValid: false,
        error: `provider_mode sandbox for ${this.providerName} is refused on the production deployment`,
        httpStatus: 500,
      };
    }

    const secretEnv = setting?.secret_env;
    if (!secretEnv) {
      return { isValid: false, error: `provider not configured: secret_env for ${this.providerName} is missing from the settings registry`, httpStatus: 500 };
    }
    const secret = process.env[secretEnv];
    if (!secret) {
      return {
        isValid: false,
        error: `provider not configured: missing ${secretEnv}`,
        httpStatus: 500,
      };
    }

    const verifyHeaders = standardWebhookHeaders(headers);
    let verified: unknown;
    try {
      verified = unwrapWebhook<unknown>(body, { headers: verifyHeaders, key: secret });
    } catch (err) {
      if (err instanceof WebhookVerificationError) {
        console.error("[whop.adapter] rejected delivery: invalid webhook signature", err.message);
        return { isValid: false, error: "Invalid Whop webhook signature", httpStatus: 401 };
      }
      if (err instanceof SyntaxError) {
        return { isValid: false, error: "Schema validation failed: body is not valid JSON", httpStatus: 400 };
      }
      // Only WebhookVerificationError (401) and SyntaxError (400) are client faults. Anything else is an internal fault,
      // so it returns 500 and the provider retries. A 400 would quarantine a valid sale as a terminal rejection.
      console.error("[whop.adapter] internal error while verifying webhook", err instanceof Error ? err.message : err);
      return { isValid: false, error: "Whop webhook verification failed internally", httpStatus: 500 };
    }

    try {
      const minimal = MinimalWhopEventSchema.safeParse(verified);
      if (minimal.success && REFUND_EVENT_TYPES.has(minimal.data.type)) {
        // A verified refund is refused with 422 (terminal, provider stops retrying). The handler quarantines it, so the
        // delivery is recorded for manual review and nothing is applied to the sale.
        return {
          isValid: false,
          error: `Whop ${minimal.data.type} recorded for manual review; refunds are not applied automatically`,
          httpStatus: 422,
        };
      }
      if (minimal.success && minimal.data.type !== SALE_EVENT_TYPE) {
        console.info(`[whop.adapter] ignoring non-sale event type=${minimal.data.type}`);
        return {
          isValid: true,
          event: {
            eventType: "ignored",
            providerName: this.providerName,
            reason: `Non-sale event: ${minimal.data.type}`,
          },
        };
      }

      const validated = WhopPaymentSucceededSchema.parse(verified);
      const data = validated.data;

      if (!isAllowedCurrency("USD")) {
        return { isValid: false, error: "USD not allowed by the currency gate", httpStatus: 400 };
      }

      const subtotalCents = parseUsdDecimalToCents(data.subtotal.amount);
      // grossCents is the amount before tax is removed. The event's totalCents below is the net figure.
      const grossCents = parseUsdDecimalToCents(data.total.amount);
      const taxCents = data.tax_amount ? parseUsdDecimalToCents(data.tax_amount.amount) : 0;
      const usdTotalCents = data.usd_total ? parseUsdDecimalToCents(data.usd_total.amount) : undefined;
      if (subtotalCents === undefined || grossCents === undefined || taxCents === undefined) {
        return { isValid: false, error: "Invalid USD settlement amount in Whop payload", httpStatus: 400 };
      }
      // Net pre-tax revenue: the amount collected (total: the price after discounts, plus any exclusive tax) less the tax
      // Whop remits as merchant of record. Subtracting the tax also covers inclusive tax, which is already inside total.
      // A discount is already out of total, so a promo-code sale is booked at what the buyer paid, not the pre-discount subtotal.
      const netCents = grossCents - taxCents;
      // Tax above the net amount means a tax rate above 100, which the table refuses after the order is written. Refuse it here.
      if (taxCents > netCents) {
        console.error("[whop.adapter] refused: tax_amount exceeds pre-tax amount");
        return { isValid: false, error: "Whop tax_amount exceeds the pre-tax amount", httpStatus: 400 };
      }
      // A discount only lowers the price, so the net amount cannot exceed the pre-discount subtotal. A payload where it does is
      // inconsistent, and it would be booked at a figure above the price, so it is refused.
      if (netCents > subtotalCents) {
        console.error("[whop.adapter] refused: total less tax exceeds subtotal");
        return { isValid: false, error: "Whop total less tax exceeds the subtotal", httpStatus: 400 };
      }

      const paidAtMs = typeof data.paid_at === "string" ? Date.parse(data.paid_at) : Number.NaN;
      const timestampSeconds = unixSeconds(verifyHeaders["webhook-timestamp"]);
      let occurredAt: string;
      let timePrecision: "milliseconds" | "seconds";
      if (Number.isFinite(paidAtMs)) {
        occurredAt = new Date(paidAtMs).toISOString();
        timePrecision = "milliseconds";
      } else if (Number.isFinite(timestampSeconds)) {
        // Degraded but usable: the sale time is the delivery timestamp, at second precision. Logged so it is never silent.
        console.error("[whop.adapter] data.paid_at missing or unparseable; sale time falls back to webhook-timestamp (seconds precision)");
        occurredAt = new Date(timestampSeconds * 1000).toISOString();
        timePrecision = "seconds";
      } else {
        return {
          isValid: false,
          error: "no usable time: data.paid_at and webhook-timestamp are both missing",
          httpStatus: 400,
        };
      }

      const totalUsd = grossCents / 100;
      const subtotalUsd = subtotalCents / 100;
      const taxUsd = taxCents / 100;
      const usdTotal = usdTotalCents !== undefined ? usdTotalCents / 100 : null;
      const taxRatePct = netCents > 0 && data.tax_amount ? Math.round((taxCents * 10000) / netCents) / 100 : 0;

      const presentmentTotal = data.presentment_total
        ? parseStrictDecimalNumber(data.presentment_total.amount, MAX_MONEY_DECIMALS)
        : undefined;
      const presentmentCurrency = data.presentment_total
        ? data.presentment_total.currency.trim().toUpperCase()
        : null;
      const presentmentTax = data.presentment_tax_amount
        ? parseStrictDecimalNumber(data.presentment_tax_amount.amount, MAX_MONEY_DECIMALS)
        : undefined;
      let presentmentSubtotal: number | null = null;
      if (data.presentment_total && data.presentment_tax_amount && data.tax_behavior === "exclusive") {
        presentmentSubtotal = subtractDecimalsTo2Dp(data.presentment_total.amount, data.presentment_tax_amount.amount);
        if (presentmentSubtotal === null) {
          console.error("[whop.adapter] presentment subtotal could not be computed exactly; recorded as not recorded", { saleId: data.id });
        }
      }
      // Presentment tax above presentment total is refused for either tax behaviour. Inclusive sales skip the subtraction
      // above, so this compares the two amounts directly. Otherwise inconsistent presentment figures would be stored.
      // The tax and the total are one presentment amount in one currency. A mismatch would subtract across currencies, so refuse it.
      if (
        data.presentment_tax_amount &&
        data.presentment_total &&
        data.presentment_tax_amount.currency.trim().toUpperCase() !== data.presentment_total.currency.trim().toUpperCase()
      ) {
        console.error("[whop.adapter] refused: presentment tax currency differs from presentment total currency");
        return { isValid: false, error: "Whop presentment tax currency differs from the presentment total currency", httpStatus: 400 };
      }
      if (presentmentTax !== undefined && presentmentTotal !== undefined && presentmentTax > presentmentTotal) {
        console.error("[whop.adapter] refused: presentment_tax_amount exceeds presentment_total");
        return { isValid: false, error: "Whop presentment_tax_amount exceeds the presentment total", httpStatus: 400 };
      }

      const quoteId = typeof data.quote_id === "string" && data.quote_id.length > 0 ? data.quote_id : null;
      let fx = presentmentFx(
        presentmentTotal,
        presentmentCurrency,
        totalUsd,
        validMoneyDecimals(data.presentment_total?.decimals),
        validMoneyDecimals(data.total.decimals),
        quoteId,
      );

      // The quote is applied only to a non-USD presentment. A USD sale is already exact (presentmentFx returns rate 1), and a
      // lookup for it would spend webhook budget for nothing. Without a recorded presentment currency the lookup cannot be used.
      if (quoteId !== null && presentmentCurrency !== null && presentmentCurrency !== "USD") {
        const quoteOutcome = await fetchExactQuoteRate(quoteId, setting, providerMode, options?.deadlineAt);
        fx = applyQuoteToFx(fx, quoteId, presentmentCurrency, quoteOutcome);
      }

      const fxRateRounded = fx.rate === null ? null : rate4(fx.rate);
      if (fxRateRounded !== null && fxRateRounded <= 0) {
        console.error("[whop.adapter] FX rate rounds to zero; recorded as not recorded", { saleId: data.id });
      }
      // The table holds a finite, positive rate no larger than numeric(14,4). Anything else would fail the insert after the order is
      // written, so it is recorded as not recorded here, with the reason logged.
      if (fxRateRounded !== null && fxRateRounded > 0 && !Number.isFinite(fxRateRounded)) {
        console.error("[whop.adapter] FX rate is not finite; recorded as not recorded", { saleId: data.id });
      }
      if (fxRateRounded !== null && Number.isFinite(fxRateRounded) && fxRateRounded > NUMERIC_14_4_MAX) {
        console.error("[whop.adapter] FX rate exceeds numeric(14,4); recorded as not recorded", { saleId: data.id });
      }
      const fxRatePerUsd =
        fxRateRounded !== null && Number.isFinite(fxRateRounded) && fxRateRounded > 0 && fxRateRounded <= NUMERIC_14_4_MAX
          ? fxRateRounded
          : null;

      const event: SaleCompletedEvent = {
        eventType: "sale_completed",
        providerName: this.providerName,
        saleId: data.id,
        productId: data.product_id,
        providerMode,
        totalCents: netCents,
        currency: "USD",
        buyerEmailHash: hashEmail(data.customer_email),
        buyerEmail: data.customer_email,
        occurredAt,
        saleSnapshot: {
          occurred_at: occurredAt,
          time_precision: timePrecision,
          settlement_currency: "USD",
          subtotal_usd: subtotalUsd,
          tax_usd: taxUsd,
          total_usd: totalUsd,
          usd_total: usdTotal,
          tax_rate_pct: taxRatePct,
          tax_behavior: typeof data.tax_behavior === "string" ? data.tax_behavior : null,
          presentment_currency: presentmentCurrency,
          presentment_subtotal: presentmentSubtotal,
          presentment_tax: presentmentTax ?? null,
          presentment_total: presentmentTotal ?? null,
          // The table requires a positive rate. A rate that rounds to zero is recorded as not recorded, never as zero.
          fx_rate_presentment_per_usd: fxRatePerUsd,
          fx_rate_low: fx.low,
          fx_rate_high: fx.high,
          fx_rate_exact: fx.exact,
          // When the rate is not stored, the source says so, so the stored row never reads as recorded with a null rate.
          fx_rate_source: fxRatePerUsd === null && fx.rate !== null ? `not recorded: the rate cannot be stored exactly (${fx.source})` : fx.source,
          quote_id: quoteId,
          billing_country: normalizeBillingCountry(data.billing_address?.country),
          provider_payment_id: data.id,
        },
        rawPayload: verified,
      };
      return { isValid: true, event };
    } catch (err: unknown) {
      if (err instanceof z.ZodError) {
        return { isValid: false, error: `Schema validation failed: ${err.message}`, httpStatus: 400 };
      }
      console.error("[whop.adapter] internal error while parsing a verified delivery:", err);
      return { isValid: false, error: "Internal Whop adapter error", httpStatus: 500 };
    }
  }

  async createCheckout(command: CheckoutCommand): Promise<CheckoutResult> {
    void command;
    return { checkoutUrl: "", providerName: this.providerName };
  }
}
