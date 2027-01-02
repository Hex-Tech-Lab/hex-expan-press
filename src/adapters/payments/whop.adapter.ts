/**
 * whop.adapter.ts — Native Whop payment provider adapter (PaymentProviderPort)
 *
 * PLAN:
 * 1. House pattern (per paddle.adapter.ts & polar.adapter.ts): Zod schema as SSOT for the verified
 *    payload, integer cents on SaleCompletedEvent.totalCents, SHA-256 hashed buyer email (plus transient
 *    buyerEmail for receipt delivery), ISO-8601 UTC timestamps, and errors are returned as results, except validatedUsdCents, which throws on an invariant break.
 *    Returned failures are WebhookParseFailure with appropriate httpStatus.
 * 2. Signature verification: delegate Standard Webhooks verification (webhook-id, webhook-timestamp,
 *    webhook-signature) to unwrapWebhook from @whop/sdk/helpers using the registry's secret_env
 *    (WHOP_SANDBOX_WEBHOOK_SECRET), passing single string headers and verbatim ws_ secret.
 * 3. Exact FX rate: when data.quote_id is present on a verified sale, await client.paymentQuotes.retrieve({ id })
 *    via @whop/sdk WhopClient. On success (USD base_currency and matching presentment currency), record
 *    fx_rate_exact and collapse the interval to that exact rate; on any lookup or validation failure,
 *    report with reportPaymentFault, keep the derived interval, record the reason in saleSnapshot.fx_rate_source,
 *    and never refuse the sale.
 * 4. Provider mode: comes from the verifying secret's name (ADR-0078 Decision 1). The registry's provider_mode must agree
 *    with it, failing closed (500) if missing, unknown or different. Whether the mode may book is decided by the shared
 *    billing engine (the booking gate), not here.
 * 5. Money normalization: parse Whop Money.amount decimal strings with a strict decimal parser (no floats)
 *    to integer cents. Refuse non-string amounts, negative amounts, or >2 decimals for settlement USD.
 *    Require USD settlement for subtotal and total (and tax_amount / usd_total when present), and check
 *    isAllowedCurrency("USD"). totalCents carries the net pre-tax USD amount: total minus tax_amount, so a discount and inclusive
 *    tax are both removed (Whop remits MoR tax). subtotal_usd keeps the pre-discount subtotal for the snapshot record.
 * 6. Event routing in parseAndValidateWebhook: a verified event whose type is in the registry's refund_events is refused
 *    with 422 for manual review and never applied. The same goes for its dispute_events, which are also reported one by one; a lost
 *    dispute names the sale, so that its link ends and its refund is booked. Emit eventType "sale_completed" only for the registry sale_event;
 *    any other string event type logs a line and returns eventType "ignored".
 * 7. canHandleWebhook: verify the registry's signature_header ("webhook-signature") is present as a non-empty string,
 *    then verify the JSON body is an object with a string top-level type (ADR 0069 item 6; identity comes from endpoint +
 *    signature, and non-sale events are verified and answered 200 ignored). A missing sale_event claims any string type and
 *    fails at parse with 500 (a configuration fault), so the provider retries until the registry is fixed.
 * 8. createCheckout: return { checkoutUrl: "", providerName: "whop" } because checkout URLs come from
 *    product_rails (matching the legacy wrapper contract).
 * 9. API key lookup: read paymentProviderSetting("whop")?.api_key_env ("WHOP_SANDBOX_API_KEY") from
 *    process.env at call time, never logging the key value.
 */
import { WhopClient } from "@whop/sdk";
import { unwrapWebhook, WebhookVerificationError } from "@whop/sdk/helpers";
import { z } from "zod";
import { parseBuyerConsent } from "./buyer_consent.ts";
import { REFERENCE_KEY } from "./whop_checkout.ts";
import { cleanAttributionId, hashEmail, MAX_MONEY_DECIMALS, NUMERIC_14_4_MAX, rate4 } from "../../../payments/src/provider.ts";
import { credentialMode } from "../../../payments/src/credential_mode.ts";
import { GLOBAL, isAllowedCurrency, paymentProviderSetting, type PaymentProviderSetting } from "../../../payments/src/settings_registry.ts";
import { budgetLeftAfterReserveMs } from "../../../payments/src/webhook_budget.ts";
import { reportPaymentFault } from "../../../payments/src/fault_reporter.ts";
import type {
  CheckoutCommand,
  CheckoutResult,
  PaymentProviderPort,
  ProviderMode,
  SaleCompletedEvent,
  WebhookParseResult,
  SettledRefund,
} from "../../domain/payments/payments.port.ts";

const STANDARD_WEBHOOK_HEADERS = ["webhook-id", "webhook-timestamp", "webhook-signature"] as const;
// The sale event name is read from the registry (sale_event) where it is used, never hard-coded here.
function registrySaleEvent(setting: { sale_event?: string | null } | undefined): string | null {
  const value = setting?.sale_event;
  return typeof value === "string" && value.trim() !== "" ? value : null;
}
// Refund events are claimed so they are recorded (quarantined, manual review), never silently ignored. They are not applied
// automatically: a refund is decided by the seller and processed by Whop, and the sale record is changed only by a reviewed step.
const STRICT_DECIMAL_RE = /^(\d+)(?:\.(\d+))?$/;
// A seconds field followed by a fractional part, as in 14:34:30.076 (ISO 8601 time with fractional seconds).
const FRACTIONAL_SECONDS_RE = /:\d{2}[.,]\d+/;

/**
 * Finite number from a non-empty string. Null, undefined, "" and non-numeric input give undefined, never 0 or NaN.
 */
function toFiniteNumber(raw: unknown): number | undefined {
  if (typeof raw !== "string" || raw.trim() === "") return undefined;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : undefined;
}

/** Parse a non-negative major-unit decimal string to integer cents without floating-point math. */
export function parseUsdDecimalToCents(raw: unknown): number | undefined {
  if (typeof raw !== "string") return undefined;
  const match = STRICT_DECIMAL_RE.exec(raw);
  if (!match) return undefined;
  const whole = match[1];
  const frac = match[2] ?? "";
  if (frac.length > 2) return undefined;
  const cents = toFiniteNumber(whole + frac.padEnd(2, "0"));
  return cents !== undefined && Number.isSafeInteger(cents) ? cents : undefined;
}

/**
 * Integer cents for a USD Money amount that the Zod schema has already validated. A failure here means the schema and the
 * parser disagree, which is an internal fault, so it throws (the caller answers 500) rather than returning a client 400.
 */
function validatedUsdCents(raw: string): number {
  const cents = parseUsdDecimalToCents(raw);
  if (cents === undefined) throw new Error("validated USD Money amount no longer parses to cents");
  return cents;
}

/** Parse a non-negative major-unit decimal string with bounded fractional precision. */
function parseStrictDecimalNumber(raw: unknown, maxDecimals: number = MAX_MONEY_DECIMALS): number | undefined {
  if (typeof raw !== "string") return undefined;
  const match = STRICT_DECIMAL_RE.exec(raw);
  if (!match) return undefined;
  const frac = match[2] ?? "";
  if (frac.length > maxDecimals) return undefined;
  return toFiniteNumber(raw);
}

/** Exact comparison of two non-negative decimal strings with BigInt, so no float rounding can hide a difference. Null if either is not strict. */
function decimalStringGreater(aStr: string, bStr: string): boolean | null {
  const aMatch = STRICT_DECIMAL_RE.exec(aStr);
  const bMatch = STRICT_DECIMAL_RE.exec(bStr);
  if (!aMatch || !bMatch) return null;
  const aFrac = aMatch[2] ?? "";
  const bFrac = bMatch[2] ?? "";
  const dp = Math.max(aFrac.length, bFrac.length);
  return BigInt(aMatch[1] + aFrac.padEnd(dp, "0")) > BigInt(bMatch[1] + bFrac.padEnd(dp, "0"));
}

/**
 * Subtract two non-negative decimal strings exactly, in integer minor units. No rounding: the result keeps the larger scale of the
 * two, so a three-decimal currency (KWD) keeps its third decimal. The snapshot schema refuses a scale its currency does not allow.
 */
function subtractDecimals(aStr: string, bStr: string): number | null {
  const aMatch = STRICT_DECIMAL_RE.exec(aStr);
  const bMatch = STRICT_DECIMAL_RE.exec(bStr);
  if (!aMatch || !bMatch) return null;
  const aFrac = aMatch[2] ?? "";
  const bFrac = bMatch[2] ?? "";
  const dp = Math.max(aFrac.length, bFrac.length);
  if (dp > MAX_MONEY_DECIMALS) return null;
  const aUnits = toFiniteNumber(aMatch[1] + aFrac.padEnd(dp, "0"));
  const bUnits = toFiniteNumber(bMatch[1] + bFrac.padEnd(dp, "0"));
  if (aUnits === undefined || bUnits === undefined || !Number.isSafeInteger(aUnits) || !Number.isSafeInteger(bUnits)) return null;
  return Number(`${aUnits - bUnits}e-${dp}`);
}

// --- SSOT Schemas (Zod) ---
const MinimalWhopEventSchema = z.object({
  type: z.string(),
});

// The two refund shapes Whop sends: the dated API carries payment_id and Money objects, the legacy one a nested payment and a number.
const WhopRefundMoneySchema = z.object({ amount: z.string(), currency: z.string().trim().min(1) });
// Only the status is strict: an unreadable id or amount must not hide which sale was refunded.
const WhopRefundNoticeSchema = z.object({
  data: z.object({
    id: z.string().min(1).nullish().catch(undefined),
    status: z.string(),
    payment_id: z.string().min(1).nullish().catch(undefined),
    payment: z.object({ id: z.string().min(1) }).nullish().catch(undefined),
    currency: z.string().trim().nullish().catch(undefined),
    amount: z.union([z.number(), WhopRefundMoneySchema]).nullish().catch(undefined),
    original_amount: WhopRefundMoneySchema.nullish().catch(undefined),
  }),
});

/** An amount without a currency, below zero, or finer than the thousandths the sale total is stored in, is absent. */
function refundMoney(value: number | null | undefined, currency: string | null | undefined): { amount: number; currency: string } | undefined {
  const amount = parseStrictDecimalNumber(String(value), 3);
  return amount !== undefined && currency ? { amount, currency } : undefined;
}

type RefundData = z.infer<typeof WhopRefundNoticeSchema>["data"];

/** What went back. Whop sends no settled amount for some older payments: the amount the processor moved then stands on its own. */
function refundedMoney({ amount, currency, original_amount }: Omit<RefundData, "status">): SettledRefund["refunded"] {
  const settled = typeof amount === "object" ? refundMoney(parseStrictDecimalNumber(amount?.amount), amount?.currency) : refundMoney(amount, currency);
  const original = refundMoney(parseStrictDecimalNumber(original_amount?.amount), original_amount?.currency);
  const money = settled ?? original;
  return money && { ...money, ...(original ? { original } : {}) };
}

/** The refunded sale and amount of a verified refund notice, or undefined while the refund is not settled or names no payment. */
function settledRefund(verified: unknown): SettledRefund | undefined {
  const parsed = WhopRefundNoticeSchema.safeParse(verified);
  if (!parsed.success || parsed.data.data.status !== "succeeded") return undefined;
  const { id, payment_id, payment } = parsed.data.data;
  const saleId = payment_id ?? payment?.id;
  if (!saleId) return undefined;
  const refunded = refundedMoney(parsed.data.data);
  // With no usable amount the refund still names its sale: the link is then kept and a person is told.
  return { saleId, ...(id ? { refundId: id } : {}), ...(refunded ? { refunded } : {}) };
}

// For the report only: a notice whose status cannot be read may still name the refund and the sale.
const WhopRefundIdsSchema = z.object({ data: WhopRefundNoticeSchema.shape.data.extend({ status: z.string().optional().catch(undefined) }) });

/** What a person is told about a verified refund notice. An error when somebody has to look: money went back for a sale the notice does
 *  not name, or the notice does not say what happened. */
function refundReport(type: string, verified: unknown): { summary: string; level: "warning" | "error"; path: string } {
  const data = WhopRefundIdsSchema.safeParse(verified).data?.data;
  if (!data) return { summary: `${type}, the notice cannot be read, nothing was changed`, level: "error", path: "refund_unreadable" };
  const sale = data.payment_id ?? data.payment?.id;
  const money = refundedMoney(data);
  const readable = Boolean(data.status?.trim());
  const facts = [
    `${type} ${data.id ?? "without id"}`,
    `sale ${sale ?? "not named"}`,
    readable && `status ${data.status}`,
    money && `${money.amount} ${money.currency.toUpperCase()}`,
  ].filter(Boolean).join(", ");
  if (!readable) return { summary: `${facts}, the status cannot be read, nothing was changed`, level: "error", path: "refund_unreadable" };
  if (data.status !== "succeeded") return { summary: `${facts}, nothing was changed`, level: "warning", path: "refund_manual_review" };
  if (!sale) return { summary: `${facts}, the sale has to be found by hand`, level: "error", path: "refund_without_sale" };
  return { summary: facts, level: "warning", path: "refund_manual_review" };
}

// Disputes, dispute alerts and complaint cases share this part. As above, only the status is strict where one is needed.
const WhopDisputeNoticeSchema = z.object({
  data: z.object({
    id: z.string().min(1).nullish().catch(undefined),
    status: z.string().nullish().catch(undefined),
    payment_id: z.string().min(1).nullish().catch(undefined),
    payment: z.object({ id: z.string().min(1) }).nullish().catch(undefined),
    currency: z.string().trim().nullish().catch(undefined),
    amount: z.number().nullish().catch(undefined),
    // The last day to answer: evidence_due_at for a dispute, needs_response_by in the older API, response_due_at (older: due_date) for a case.
    evidence_due_at: z.string().nullish().catch(undefined),
    needs_response_by: z.string().nullish().catch(undefined),
    response_due_at: z.string().nullish().catch(undefined),
    due_date: z.string().nullish().catch(undefined),
    // An inquiry comes before a dispute and moves no money. An alert says whether Whop has already refunded the payment.
    // A mark that cannot be read ends no sale either, and the person is told so.
    inquiry: z.union([z.boolean(), z.literal("unreadable")]).optional().catch("unreadable"),
    auto_refunded: z.boolean().nullish().catch(undefined),
    // A case only: who won, and whose money went back. "platform" means Whop paid and the seller keeps the money.
    outcome: z.string().nullish().catch(undefined),
    refund: z.string().nullish().catch(undefined),
  }),
});

/** The dispute statuses in which the money goes back to the buyer. "prevented": it went back before any ruling, and settles like lost. */
const DISPUTE_MONEY_BACK: ReadonlySet<string> = new Set(["lost", "prevented"]);

interface DisputeNotice {
  /** What a person reads: the kind of notice, its sale, state, amount and last day to answer. No buyer data. */
  summary: string;
  /** Set only for a dispute that is lost. Whop sends no refund notice for it, so this is the only sign that the sale is undone. */
  refund?: SettledRefund;
}

/**
 * Reads a verified notice about a dispute, a dispute alert or a complaint case. A lost dispute names its own id, not a refund id: a
 * prevented dispute can follow a refund notice of the same money, and two refunds of one sale would be added up.
 */
function disputeNotice(type: string, verified: unknown): DisputeNotice {
  const data = WhopDisputeNoticeSchema.safeParse(verified).data?.data;
  const saleId = data?.payment_id ?? data?.payment?.id;
  const money = refundMoney(data?.amount, data?.currency);
  const due = data?.evidence_due_at ?? data?.needs_response_by ?? data?.response_due_at ?? data?.due_date;
  const facts = [
    `${type} ${data?.id ?? "without id"}`,
    `sale ${saleId ?? "not named"}`,
    data?.status && `status ${data.status}`,
    data?.outcome && `outcome ${data.outcome}`,
    data?.refund && `refund by ${data.refund}`,
    money && `${money.amount} ${money.currency.toUpperCase()}`,
    data?.inquiry && (data.inquiry === true ? "only an inquiry" : "inquiry mark unreadable, sale not ended"),
    data?.auto_refunded && "already refunded by Whop",
    due && `answer by ${due}`,
  ];
  const lost = type.startsWith("dispute.") && !data?.inquiry && DISPUTE_MONEY_BACK.has(data?.status ?? "");
  return {
    summary: facts.filter(Boolean).join(", "),
    ...(lost && saleId ? { refund: { saleId, ...(data?.id ? { disputeId: data.id } : {}), ...(money ? { refunded: money } : {}) } } : {}),
  };
}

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
  type: z.string().min(1), // the caller checks it against the registry sale_event before this schema runs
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
    // Copied by Whop from the checkout configuration our checkout created (whop_checkout.ts). Read for the buyer's consent and the link source.
    metadata: z.record(z.string(), z.unknown()).nullish(),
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

/** Unix seconds from the Standard Webhooks timestamp header. Only plain digits count; anything else is undefined. */
function unixSeconds(raw: string | undefined): number | undefined {
  return typeof raw === "string" && /^\d+$/.test(raw) ? toFiniteNumber(raw) : undefined;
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
    reportPaymentFault(new Error(reason), { area: "whop.quote", extra: { quoteId } });
    return { ok: false, reason };
  }
  if (credentialMode(apiKeyEnv) !== providerMode) {
    const reason = `quote lookup skipped: the name ${apiKeyEnv} does not say ${providerMode}, the provider_mode`;
    reportPaymentFault(new Error(reason), { area: "whop.quote", extra: { quoteId } });
    return { ok: false, reason };
  }
  const apiKey = process.env[apiKeyEnv];
  if (!apiKey) {
    const reason = `quote lookup skipped: missing ${apiKeyEnv}`;
    reportPaymentFault(new Error(reason), { area: "whop.quote", extra: { quoteId } });
    return { ok: false, reason };
  }

  const baseUrl = setting?.base_urls?.[providerMode];
  if (!baseUrl) {
    const reason = `quote lookup skipped: base_urls.${providerMode} is not set in the settings registry`;
    reportPaymentFault(new Error(reason), { area: "whop.quote", extra: { quoteId } });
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
        reportPaymentFault(new Error(reason), { area: "whop.quote", extra: { quoteId } });
        return { ok: false, reason };
      }
      quote = await client.paymentQuotes.retrieve({ id: quoteId }, { abortSignal: AbortSignal.timeout(lookupMs) });
    } else {
      // No deadline: the registry quote timeout still bounds the lookup, so the SDK default cannot stretch it.
      quote = await client.paymentQuotes.retrieve({ id: quoteId }, { abortSignal: AbortSignal.timeout(GLOBAL.payments.whop_quote_timeout_ms) });
    }

    if (!quote || typeof quote !== "object") {
      const reason = "quote lookup returned an invalid quote object";
      reportPaymentFault(new Error(reason), { area: "whop.quote", extra: { quoteId } });
      return { ok: false, reason };
    }
    if (typeof quote.id !== "string" || quote.id !== quoteId) {
      const reason = "quote lookup returned a different quote id";
      reportPaymentFault(new Error(reason), { area: "whop.quote", extra: { requestedQuoteId: quoteId } });
      return { ok: false, reason };
    }
    if (typeof quote.base_currency !== "string" || quote.base_currency.trim() === "") {
      const reason = "quote base_currency is missing or not a string";
      reportPaymentFault(new Error(reason), { area: "whop.quote", extra: { quoteId } });
      return { ok: false, reason };
    }
    if (typeof quote.currency !== "string" || quote.currency.trim() === "") {
      const reason = "quote currency is missing or not a string";
      reportPaymentFault(new Error(reason), { area: "whop.quote", extra: { quoteId } });
      return { ok: false, reason };
    }

    const base = quote.base_currency.trim().toUpperCase();
    const currency = quote.currency.trim().toUpperCase();
    if (base !== "USD") {
      const reason = `quote base currency is ${base}, not USD`;
      reportPaymentFault(new Error(reason), { area: "whop.quote", extra: { quoteId } });
      return { ok: false, reason };
    }
    if (quote.exchange_rate === null) {
      if (currency === "USD") {
        return { ok: true, rate: 1, exact: "1", currency };
      }
      const reason = `quote converted to ${currency} but carries no exchange_rate`;
      reportPaymentFault(new Error(reason), { area: "whop.quote", extra: { quoteId } });
      return { ok: false, reason };
    }
    if (typeof quote.exchange_rate !== "string" || !POSITIVE_DECIMAL_RE.test(quote.exchange_rate)) {
      const reason = "quote exchange_rate is not a positive decimal string";
      reportPaymentFault(new Error(reason), { area: "whop.quote", extra: { quoteId } });
      return { ok: false, reason };
    }
    const rate = toFiniteNumber(quote.exchange_rate);
    if (rate === undefined || rate <= 0) {
      const reason = "quote exchange_rate is not a positive finite number";
      reportPaymentFault(new Error(reason), { area: "whop.quote", extra: { quoteId } });
      return { ok: false, reason };
    }
    return { ok: true, rate, exact: quote.exchange_rate, currency };
  } catch (err) {
    const reason = `quote lookup failed: ${err instanceof Error ? err.name : "unknown error"}`;
    reportPaymentFault(err, { area: "whop.quote", extra: { quoteId } });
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
    reportPaymentFault(new Error(reason), { area: "whop.quote", extra: { quoteId } });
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

export class WhopAdapter implements PaymentProviderPort {
  readonly providerName = "whop";

  /** Refund notice event names, from the registry (refund_events). Claimed on the Whop route and refused for manual review. */
  private refundEvents(): ReadonlySet<string> {
    return new Set(paymentProviderSetting(this.providerName)?.refund_events ?? []);
  }

  /** Notices about disputes and complaint cases, from the registry (dispute_events). */
  private disputeEvents(): ReadonlySet<string> {
    return new Set(paymentProviderSetting(this.providerName)?.dispute_events ?? []);
  }

  canHandleWebhook(headers: Record<string, string | string[] | undefined>, body: string): boolean {
    // The header name comes from the registry only. A missing setting refuses the delivery rather than guessing a header.
    const sigHeaderName = paymentProviderSetting(this.providerName)?.signature_header;
    if (!sigHeaderName) return false;
    const sigHeader = readSingleHeader(headers, sigHeaderName);
    if (!sigHeader || sigHeader.trim() === "") return false;
    if (typeof body !== "string" || body.length === 0) return false;

    // A missing sale_event is still claimed, so parseAndValidateWebhook answers 500 and the provider retries. That method reports
    // the configuration fault once, after verification; nothing is reported here, before authentication (cubic P2, PR 170).
    try {
      const parsed: unknown = JSON.parse(body);
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return false;
      const type = (parsed as { type?: unknown }).type;
      return typeof type === "string";
    } catch {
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
    const saleEvent = registrySaleEvent(setting);

    const secretEnv = setting?.secret_env;
    if (!secretEnv) {
      const error = `provider not configured: secret_env for ${this.providerName} is missing from the settings registry`;
      reportPaymentFault(new Error(error), { area: "whop.adapter", level: "error", tags: { path: "config_secret_env" } });
      return { isValid: false, error, httpStatus: 500, reported: true };
    }
    const secret = process.env[secretEnv];
    if (!secret) {
      const error = `provider not configured: missing ${secretEnv}`;
      reportPaymentFault(new Error(error), { area: "whop.adapter", level: "error", tags: { path: "config_secret_missing" } });
      return { isValid: false, error, httpStatus: 500, reported: true };
    }

    const verifyHeaders = standardWebhookHeaders(headers);
    let verified: unknown;
    try {
      verified = unwrapWebhook<unknown>(body, { headers: verifyHeaders, key: secret });
    } catch (err) {
      if (err instanceof WebhookVerificationError) {
        // Not reported here: a bad signature is unauthenticated traffic, and the route reports 401s through its per-process
        // dedupe so public traffic cannot flood Sentry. Reporting here too sent a second, undeduped event (cubic P2, PR 175).
        console.warn("[whop.verify] webhook signature refused (401)");
        return { isValid: false, error: "Invalid Whop webhook signature", httpStatus: 401 };
      }
      if (err instanceof SyntaxError) {
        // Fixed diagnostic: V8 quotes a slice of the signed body in the parser message, and that must not reach Sentry.
        reportPaymentFault(new Error("invalid_webhook_json"), { area: "whop.adapter", level: "warning", tags: { path: "invalid_json" } });
        return { isValid: false, error: "Schema validation failed: body is not valid JSON", httpStatus: 400, reported: true };
      }
      // Only WebhookVerificationError (401) and SyntaxError (400) are client faults. Anything else is an internal fault,
      // so it returns 500 and the provider retries. A 400 would quarantine a valid sale as a terminal rejection.
      reportPaymentFault(err, { area: "whop.verify" });
      return { isValid: false, error: "Whop webhook verification failed internally", httpStatus: 500, reported: true };
    }

    try {
      const minimal = MinimalWhopEventSchema.safeParse(verified);
      if (minimal.success && this.refundEvents().has(minimal.data.type)) {
        // A verified refund is refused with 422 (terminal, provider stops retrying). The handler quarantines it, so the
        // delivery is recorded for manual review and nothing is applied to the sale. A settled refund also ends the download link.
        const { summary, level, path } = refundReport(minimal.data.type, verified);
        reportPaymentFault(new Error(`Whop refund, held for manual review: ${summary}`), { area: "whop.adapter", level, tags: { path } });
        return {
          isValid: false,
          error: `Whop ${minimal.data.type} recorded for manual review; refunds are not applied automatically`,
          httpStatus: 422,
          reported: true,
          refund: settledRefund(verified),
        };
      }
      if (minimal.success && this.disputeEvents().has(minimal.data.type)) {
        // Kept for a person like a refund notice: Whop decides by itself when nobody answers in time.
        const { summary, refund } = disputeNotice(minimal.data.type, verified);
        reportPaymentFault(new Error(`Whop needs a look: ${summary}`), { area: "whop.dispute", level: "error", tags: { path: minimal.data.type } });
        return {
          isValid: false,
          error: `Whop ${minimal.data.type} recorded for manual review`,
          httpStatus: 422,
          reported: true,
          ...(refund ? { refund } : {}),
        };
      }
      // The mode gates run after verification and the refund refusal. An unverified request keeps its 401 and a verified refund
      // keeps its 422, whatever the mode, so every refund is recorded for manual review. The gates cover sale processing and
      // ignored non-sale events: a closed mode answers 500 there so the provider retries.
      if (providerMode === null) {
        const error = `provider not configured: provider_mode for ${this.providerName} is missing or not live/sandbox in the settings registry`;
        reportPaymentFault(new Error(error), { area: "whop.adapter", level: "error", tags: { path: "config_provider_mode" } });
        return { isValid: false, error, httpStatus: 500, reported: true };
      }
      if (credentialMode(secretEnv) !== providerMode) {
        const error = `provider not configured: provider_mode ${providerMode} does not match the mode of the credential ${secretEnv}`;
        reportPaymentFault(new Error(error), { area: "whop.adapter", level: "error", tags: { path: "config_provider_mode_conflict" } });
        return { isValid: false, error, httpStatus: 500, reported: true };
      }
      // The booking switches (S2, S3, I1) are NOT checked here. They are enforced once, in the shared billing engine
      // (src/use_cases/billing/process_billing_webhook.ts, the booking gate), so Whop, Paddle and Creem all pass the same seam.
      // This adapter only states the provider mode of the sale.
      if (saleEvent === null) {
        // Refunds were refused above; a sale cannot be classified without the registry sale_event. 500 so the provider retries.
        const error = `provider not configured: sale_event for ${this.providerName} is missing from the settings registry`;
        reportPaymentFault(new Error(error), { area: "whop.adapter", level: "error", tags: { path: "config_sale_event" } });
        return { isValid: false, error, httpStatus: 500, reported: true };
      }
      if (minimal.success && minimal.data.type !== saleEvent) {
        // A verified, non-sale event is answered 200 "ignored" (not a fault), but it is reported so it is visible. The reporter
        // offers warning or error levels only, so this is a warning.
        reportPaymentFault(new Error(`ignoring non-sale event type=${minimal.data.type}`), {
          area: "whop.adapter",
          level: "warning",
          tags: { path: "non_sale_ignored" },
        });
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
        // A closed gate is a configuration fault, not a bad payload: 500 so the provider retries once the gate is open.
        const error = "USD not allowed by the currency gate";
        reportPaymentFault(new Error(error), { area: "whop.adapter", level: "error", tags: { path: "config_usd_gate" } });
        return { isValid: false, error, httpStatus: 500, reported: true };
      }

      // The Zod refine on each USD Money amount is the one check. These calls only convert the validated strings to cents.
      const subtotalCents = validatedUsdCents(data.subtotal.amount);
      // grossCents is the amount before tax is removed. The event's totalCents below is the net figure.
      const grossCents = validatedUsdCents(data.total.amount);
      const taxCents = data.tax_amount ? validatedUsdCents(data.tax_amount.amount) : 0;
      const usdTotalCents = data.usd_total ? validatedUsdCents(data.usd_total.amount) : undefined;
      // Net pre-tax revenue: the amount collected (total: the price after discounts, plus any exclusive tax) less the tax
      // Whop remits as merchant of record. Subtracting the tax also covers inclusive tax, which is already inside total.
      // A discount is already out of total, so a promo-code sale is booked at what the buyer paid, not the pre-discount subtotal.
      const netCents = grossCents - taxCents;
      // Tax above the net amount means a tax rate above 100, which the table refuses after the order is written. Refuse it here.
      if (taxCents > netCents) {
        reportPaymentFault(new Error("refused: tax_amount exceeds pre-tax amount"), { area: "whop.refused", level: "warning" });
        return { isValid: false, error: "Whop tax_amount exceeds the pre-tax amount", httpStatus: 400, reported: true };
      }
      // A discount only lowers the price, so the net amount cannot exceed the pre-discount subtotal. A payload where it does is
      // inconsistent, and it would be booked at a figure above the price, so it is refused.
      if (netCents > subtotalCents) {
        reportPaymentFault(new Error("refused: total less tax exceeds subtotal"), { area: "whop.refused", level: "warning" });
        return { isValid: false, error: "Whop total less tax exceeds the subtotal", httpStatus: 400, reported: true };
      }

      const paidAtText = typeof data.paid_at === "string" ? data.paid_at : null;
      const paidAtMs = paidAtText !== null ? Date.parse(paidAtText) : Number.NaN;
      const timestampSeconds = unixSeconds(verifyHeaders["webhook-timestamp"]);
      let occurredAt: string;
      let timePrecision: "milliseconds" | "seconds";
      if (Number.isFinite(paidAtMs)) {
        occurredAt = new Date(paidAtMs).toISOString();
        // Precision follows the text Whop sent: a fractional-seconds part is milliseconds, a whole-second stamp is seconds.
        timePrecision = paidAtText !== null && FRACTIONAL_SECONDS_RE.test(paidAtText) ? "milliseconds" : "seconds";
      } else if (timestampSeconds !== undefined) {
        // Degraded but usable: the sale time is the delivery timestamp, at second precision. Logged so it is never silent.
        reportPaymentFault(new Error("data.paid_at missing or unparseable; sale time falls back to webhook-timestamp (seconds precision)"), { area: "whop.time", level: "warning" });
        occurredAt = new Date(timestampSeconds * 1000).toISOString();
        timePrecision = "seconds";
      } else {
        // A terminal refusal: reported so it is never silent. The provider gets 400 and the row is kept for review.
        reportPaymentFault(new Error("no usable time: data.paid_at and webhook-timestamp are both missing"), {
          area: "whop.time",
          level: "warning",
          tags: { path: "no_usable_time" },
        });
        return {
          isValid: false,
          error: "no usable time: data.paid_at and webhook-timestamp are both missing",
          httpStatus: 400,
          // Reported just above: marked so the handler does not send a second event for the same refusal (cubic P2, PR 175).
          reported: true,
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
        presentmentSubtotal = subtractDecimals(data.presentment_total.amount, data.presentment_tax_amount.amount);
        if (presentmentSubtotal === null) {
          reportPaymentFault(new Error("presentment subtotal could not be computed exactly; recorded as not recorded"), { area: "whop.fx", level: "warning", extra: { saleId: data.id } });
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
        reportPaymentFault(new Error("refused: presentment tax currency differs from presentment total currency"), { area: "whop.refused", level: "warning" });
        return { isValid: false, error: "Whop presentment tax currency differs from the presentment total currency", httpStatus: 400, reported: true };
      }
      // Exact comparison of the decimal strings. Doubles cannot tell apart two eight-decimal amounts of similar size.
      // A null result means an amount was not a strict decimal string. It is refused and reported, never skipped.
      const taxOverTotal =
        presentmentTax !== undefined && presentmentTotal !== undefined && data.presentment_tax_amount && data.presentment_total
          ? decimalStringGreater(data.presentment_tax_amount.amount, data.presentment_total.amount)
          : false;
      if (taxOverTotal === null) {
        reportPaymentFault(new Error("refused: presentment amounts are not strict decimal strings"), { area: "whop.refused", level: "warning" });
        return { isValid: false, error: "Whop presentment amounts are not strict decimal strings", httpStatus: 400, reported: true };
      }
      if (taxOverTotal) {
        reportPaymentFault(new Error("refused: presentment_tax_amount exceeds presentment_total"), { area: "whop.refused", level: "warning" });
        return { isValid: false, error: "Whop presentment_tax_amount exceeds the presentment total", httpStatus: 400, reported: true };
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
        reportPaymentFault(new Error("FX rate rounds to zero; recorded as not recorded"), { area: "whop.fx", level: "warning", extra: { saleId: data.id } });
      }
      // The table holds a finite, positive rate no larger than numeric(14,4). Anything else would fail the insert after the order is
      // written, so it is recorded as not recorded here, with the reason logged.
      if (fxRateRounded !== null && fxRateRounded > 0 && !Number.isFinite(fxRateRounded)) {
        reportPaymentFault(new Error("FX rate is not finite; recorded as not recorded"), { area: "whop.fx", level: "warning", extra: { saleId: data.id } });
      }
      if (fxRateRounded !== null && Number.isFinite(fxRateRounded) && fxRateRounded > NUMERIC_14_4_MAX) {
        reportPaymentFault(new Error("FX rate exceeds numeric(14,4); recorded as not recorded"), { area: "whop.fx", level: "warning", extra: { saleId: data.id } });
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
        // F-1 (PR 171): consent rides on the checkout configuration's metadata, which Whop copies onto the payment. Same rules as
        // Paddle and Creem (buyer_consent.ts): absent or malformed is undefined, which the order stores as NULL.
        buyerEmailConsent: parseBuyerConsent(data.metadata?.[GLOBAL.delivery.buyer_consent_metadata_key], {
          key: GLOBAL.delivery.buyer_consent_metadata_key,
          transactionId: data.id,
        }),
        // The source named in the link the buyer followed. Absent (no link known) or unsafe: not stored, the sale is booked all the same.
        attributionId: cleanAttributionId(data.metadata?.[REFERENCE_KEY]),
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
        // Sentry gets a fixed message and the failing field name (a path, never a value). The caller still gets the Zod text.
        const field = err.issues[0]?.path.map(String).join(".") || "unknown";
        reportPaymentFault(new Error("schema_validation_failed"), { area: "whop.adapter", level: "warning", tags: { path: "schema", field } });
        return { isValid: false, error: `Schema validation failed: ${err.message}`, httpStatus: 400, reported: true };
      }
      reportPaymentFault(err, { area: "whop.parse" });
      return { isValid: false, error: "Internal Whop adapter error", httpStatus: 500, reported: true };
    }
  }

  async createCheckout(command: CheckoutCommand): Promise<CheckoutResult> {
    void command;
    return { checkoutUrl: "", providerName: this.providerName };
  }
}
