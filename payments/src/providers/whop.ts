// whop.ts — legacy-shape Whop webhook helper. It is NOT wired into the webhook route: the Whop path is WhopAdapter
// (src/adapters/payments/whop.adapter.ts). On this branch web/app/api/billing/webhook/verifiers.ts does not register Whop. Kept for the payments/
// test suite until it is retired. The registry entry is enabled: true, but this helper is not the route path.
//
// SIGNATURE: Standard Webhooks (webhook-id, webhook-timestamp, webhook-signature). Verification is the
// official SDK helper unwrapWebhook from @whop/sdk/helpers. No signature code is written here (ADR 0099, SDK rule).
// The secret is a ws_ string passed verbatim.
//
// PAYLOAD: data is a Payment object (SDK types/Payment.d.ts). Money is a Money object (SDK types/Money.d.ts):
// amount is a major-unit decimal string ("10.26" = ten dollars and 26 cents), currency is lowercase ISO 4217.
// Settlement is USD. The buyer's own currency (any ISO 4217 code, set by the buyer's location) is presentment_*.
//
// SALE AMOUNT: net pre-tax revenue = total minus tax, in USD, as whop.adapter.ts books it. Whop collects and remits tax as
// merchant of record, so tax is not revenue.
// SNAPSHOT: every figure as it stood at the moment of sale, including the paid_at instant to the millisecond, so a later
// question about the sale is answered from the record and not from current rates. No selling-country restriction:
// any buyer may purchase; the snapshot records the billing country.
//
// Provider literals (sale event, secret env name, field map) come from the settings registry, with inline
// fallbacks that mirror the committed registry, as the Paddle adapter does.
import { unwrapWebhook, WebhookVerificationError } from "@whop/sdk/helpers";
import type { IncomingHttpHeaders } from "node:http";
import type { CheckoutProvider, ParseResult, ProviderName, SaleEvent } from "../provider.ts";
import { hashEmail, MAX_MONEY_DECIMALS, rate4, strictAmount } from "../provider.ts";
import { getPath, isAllowedCurrency, isNonProductionRuntime, paymentProviderSetting } from "../settings_registry.ts";
import { reportPaymentFault } from "../fault_reporter.ts";

const NAME: ProviderName = "whop";

const CFG = paymentProviderSetting(NAME);
const SALE_EVENT = String(CFG?.sale_event ?? "payment.succeeded");
const SECRET_ENV = String(CFG?.secret_env ?? "WHOP_SANDBOX_WEBHOOK_SECRET");
const FM = (CFG?.field_map ?? {}) as Record<string, string | undefined>;

export type WhopMode = "live" | "sandbox";

/** The environment from the settings registry, or null when it is missing or not one of the two known modes. Null means refuse: a sale is never booked without a known mode. */
export function resolveProviderMode(setting: { provider_mode?: unknown } | undefined): WhopMode | null {
  const mode = setting?.provider_mode;
  return mode === "live" || mode === "sandbox" ? mode : null;
}

const STANDARD_WEBHOOK_HEADERS = ["webhook-id", "webhook-timestamp", "webhook-signature"] as const;

interface WhopEnvelope {
  type?: string;
  action?: string;
  data?: unknown;
}

/** Copies the three Standard Webhooks headers, lower-cased as Node delivers them. Missing ones stay absent so the SDK reports them. */
function standardWebhookHeaders(headers: IncomingHttpHeaders): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of STANDARD_WEBHOOK_HEADERS) {
    const value = headers[name];
    if (typeof value === "string") out[name] = value;
  }
  return out;
}

/** A refusal: reported through reportPaymentFault (console and Sentry), then returned as the same ok:false value as before. */
function refuse(status: number, error: string, path: string, level: "warning" | "error" = "warning"): ParseResult {
  reportPaymentFault(new Error(error), { area: "whop.provider", level, tags: { path } });
  return { ok: false, status, error };
}

/** Major-unit amount from a Money object's amount string, or undefined. Bare numbers are refused (not the documented shape). */
function money(body: unknown, amountPath: string | undefined): number | undefined {
  // Whop documents Money.amount as a decimal string in major units. A bare JSON number is outside that shape and is
  // refused (undefined), never read as dollars.
  const raw = getPath(body, amountPath);
  return typeof raw === "string" ? strictAmount(raw) : undefined;
}

/** Rounds to cents, for derived figures such as the tax rate. */
function cents(value: number): number {
  return Math.round(value * 100) / 100;
}

/** Two-letter uppercase ISO 3166-1 alpha-2 country code, or null when absent, empty, or malformed. */
function normalizeBillingCountry(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const code = raw.trim().toUpperCase();
  return /^[A-Z]{2}$/.test(code) ? code : null;
}

/** Unix seconds from the Standard Webhooks timestamp header. Only plain digits count; anything else is NaN, never a silent 0. */
function unixSeconds(raw: string | undefined): number {
  return typeof raw === "string" && /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
}

/** Decimal places a Money object carries (Money.decimals), or undefined when the payload omits or garbles it. */
function decimalsAt(body: unknown, path: string | undefined): number | undefined {
  const value = getPath(body, path);
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= MAX_MONEY_DECIMALS ? value : undefined;
}

/**
 * The interval the true presentment-per-USD rate lies in, given that each recorded amount is rounded to its own decimals.
 * The true amount lies within half a unit of the recorded one, so the ratio lies between the two corner ratios.
 * Widened outward to 6 dp so the recorded interval always contains the true rate. Null when no interval is provable.
 */
function rateBounds(presentment: number, total: number, presentmentDp: number, totalDp: number): { low: number; high: number } | null {
  const halfPresentment = 0.5 * 10 ** -presentmentDp;
  const halfTotal = 0.5 * 10 ** -totalDp;
  if (presentment <= 0 || total - halfTotal <= 0) return null;
  const low = (presentment - halfPresentment) / (total + halfTotal);
  const high = (presentment + halfPresentment) / (total - halfTotal);
  return { low: Math.floor(low * 1e6) / 1e6, high: Math.ceil(high * 1e6) / 1e6 };
}

interface FxRecord {
  rate: number | null;
  low: number | null;
  high: number | null;
  source: string;
}

/**
 * What the buyer's currency did to the price, recorded as far as the payload allows. USD presentment is no conversion:
 * rate 1, exact. Otherwise the recorded rate is the midpoint of the interval the two rounded amounts allow. The exact
 * rate needs the payment quote, which is looked up separately when quote_id is present.
 */
function presentmentFx(
  presentment: number | undefined,
  presentmentCurrency: string | null,
  total: number,
  presentmentDp: number | undefined,
  totalDp: number | undefined,
  quoteId: string | null,
): FxRecord {
  if (presentmentCurrency === "USD") return { rate: 1, low: 1, high: 1, source: "no conversion: buyer currency is USD" };
  if (presentment === undefined || presentmentCurrency === null) {
    return { rate: null, low: null, high: null, source: "not recorded: presentment amount missing from payload" };
  }
  const rate = total > 0 ? presentment / total : null;
  const bounds = presentmentDp !== undefined && totalDp !== undefined ? rateBounds(presentment, total, presentmentDp, totalDp) : null;
  const quoteNote = quoteId ? `; quote ${quoteId} lookup pending for the exact rate` : "; no quote on payment, exact rate not stored by Whop";
  if (bounds === null) {
    return { rate, low: null, high: null, source: `derived; rounding of the two amounts unknown (decimals missing)${quoteNote}` };
  }
  return { rate, low: bounds.low, high: bounds.high, source: `derived from two rounded amounts; true rate lies in [fx_rate_low, fx_rate_high]${quoteNote}` };
}

export const whopProvider: CheckoutProvider = {
  name: NAME,
  // Whop and Polar both sign with Standard Webhooks, so the header cannot tell them apart. A Whop delivery is one whose
  // event is the registry's sale event. Other Whop events are not claimed here yet. This helper has no production caller; the live Whop path is WhopAdapter.
  claimsWebhook(rawBody: string): boolean {
    try {
      const envelope = JSON.parse(rawBody) as WhopEnvelope | null;
      return envelope !== null && typeof envelope === "object" && (envelope.type ?? envelope.action) === SALE_EVENT;
    } catch (err) {
      // Not JSON, so it cannot be a Whop delivery. Reported through reportPaymentFault (console and Sentry), so a malformed delivery is never silently dropped.
      reportPaymentFault(err, { area: "whop.provider", level: "warning", tags: { path: "claim_not_json" } });
      return false;
    }
  },
  parseWebhook(headers, rawBody, secret): ParseResult {
    if (!secret) {
      const error = `provider not configured: missing ${SECRET_ENV}`;
      reportPaymentFault(new Error(error), { area: "whop.provider", level: "error", tags: { path: "config_whop_helper_secret" } });
      return { ok: false, status: 500, error };
    }
    if (!CFG?.field_map) {
      const error = `provider not configured: field_map for ${NAME} is missing in the settings registry`;
      reportPaymentFault(new Error(error), { area: "whop.provider", level: "error", tags: { path: "config_whop_helper_field_map" } });
      return { ok: false, status: 500, error };
    }
    const providerMode = resolveProviderMode(paymentProviderSetting(NAME));
    if (providerMode === null) {
      const error = `provider not configured: provider_mode for ${NAME} is missing or not live/sandbox in the settings registry`;
      reportPaymentFault(new Error(error), { area: "whop.provider", level: "error", tags: { path: "config_whop_helper_provider_mode" } });
      return { ok: false, status: 500, error };
    }
    // Defence in depth: a sandbox registry entry must never book a sale on the production deployment.
    if (providerMode === "sandbox" && !isNonProductionRuntime()) {
      const error = `provider_mode sandbox for ${NAME} is refused on the production deployment`;
      reportPaymentFault(new Error(error), { area: "whop.provider", level: "error", tags: { path: "config_whop_helper_sandbox_production" } });
      return { ok: false, status: 500, error };
    }

    const verifyHeaders = standardWebhookHeaders(headers);
    let body: WhopEnvelope;
    try {
      body = unwrapWebhook<WhopEnvelope>(rawBody.toString("utf8"), { headers: verifyHeaders, key: secret });
    } catch (err) {
      const reason = err instanceof WebhookVerificationError ? "invalid webhook signature" : "webhook body could not be verified";
      reportPaymentFault(err, { area: "whop.provider", level: "warning", tags: { path: "verify" }, extra: { reason } });
      return { ok: false, status: err instanceof WebhookVerificationError ? 401 : 400, error: reason };
    }

    const eventType = body?.type ?? body?.action;
    if (eventType !== SALE_EVENT) {
      return { ok: false, status: 202, error: `ignored non-sale event: ${typeof eventType === "string" ? eventType : "<none>"}` };
    }

    const saleId = getPath(body, FM.sale_id);
    const productId = getPath(body, FM.product_id);
    const email = getPath(body, FM.email);

    // Settlement: subtotal (the sale amount) and total must both be USD. Anything else is refused loudly.
    const subtotalCurrency = String(getPath(body, FM.subtotal_currency) ?? "").toUpperCase();
    const totalCurrency = String(getPath(body, FM.total_currency) ?? "").toUpperCase();
    const subtotal = money(body, FM.subtotal_amount);
    const total = money(body, FM.total_amount);
    const tax = money(body, FM.tax_amount);
    const usdTotal = money(body, FM.usd_total_amount);
    const taxBehavior = getPath(body, FM.tax_behavior);
    const presentmentTotal = money(body, FM.presentment_total_amount);
    const presentmentCurrency = String(getPath(body, FM.presentment_total_currency) ?? "").toUpperCase() || null;
    const presentmentTax = money(body, FM.presentment_tax_amount);
    const billingCountry = getPath(body, FM.billing_country);
    const quoteId = getPath(body, FM.quote_id);

    if (typeof saleId !== "string" || saleId === "") return refuse(400, "missing data.id", "missing_id");
    if (typeof productId !== "string" || productId === "") return refuse(400, "missing data.product_id", "missing_product_id");
    if (subtotal === undefined || subtotal < 0) return refuse(400, "invalid data.subtotal.amount (Money string expected)", "invalid_subtotal");
    if (total === undefined || total < 0) return refuse(400, "invalid data.total.amount (Money string expected)", "invalid_total");
    // A tax_amount object that is present but is not a Money value (missing or non-string amount) is refused, never booked as zero tax.
    // The container path is derived from the registry's tax_amount path, not written here.
    const taxContainer = FM.tax_amount?.replace(/\.amount$/, "");
    const taxObject = taxContainer ? getPath(body, taxContainer) : undefined;
    const taxPresent = taxObject !== undefined && taxObject !== null;
    if (taxPresent && tax === undefined) return refuse(400, "invalid data.tax_amount (Money object with a string amount expected)", "invalid_tax_amount");
    if (taxPresent && tax !== undefined && String(getPath(body, FM.tax_currency) ?? "").toUpperCase() !== "USD") {
      return refuse(400, "invalid data.tax_amount.currency (tax must be USD)", "tax_currency");
    }
    if (tax !== undefined && tax < 0) return refuse(400, "invalid data.tax_amount.amount (negative tax amount)", "negative_tax");
    if (presentmentTax !== undefined && presentmentTax < 0) {
      return refuse(400, "invalid data.presentment_tax_amount.amount (negative presentment tax amount)", "negative_presentment_tax");
    }
    if (subtotalCurrency !== "USD" || totalCurrency !== "USD") {
      return refuse(400, `settlement must be USD, got subtotal=${subtotalCurrency || "<none>"} total=${totalCurrency || "<none>"}`, "settlement_currency");
    }
    if (!isAllowedCurrency("USD")) return refuse(400, "USD not allowed by the currency gate", "usd_gate", "error");
    if (typeof email !== "string" || !email.includes("@")) return refuse(400, "missing data.customer_email", "missing_email");

    // The moment of sale, to the millisecond: Payment.paid_at (ISO 8601 with milliseconds). Fallback: the webhook timestamp, seconds only.
    const paidAt = getPath(body, FM.paid_at);
    const paidAtMs = typeof paidAt === "string" ? Date.parse(paidAt) : NaN;
    const timestampSeconds = unixSeconds(verifyHeaders["webhook-timestamp"]);
    let occurredAt: string;
    let timePrecision: "milliseconds" | "seconds";
    if (Number.isFinite(paidAtMs)) {
      occurredAt = new Date(paidAtMs).toISOString();
      timePrecision = "milliseconds";
    } else if (Number.isFinite(timestampSeconds)) {
      occurredAt = new Date(timestampSeconds * 1000).toISOString();
      timePrecision = "seconds";
    } else {
      return refuse(400, "no usable time: data.paid_at and webhook-timestamp are both missing", "no_usable_time");
    }

    // Snapshot: every figure the customer could be asked about, as they stood at the moment of sale.
    const taxRatePct = subtotal > 0 && tax !== undefined ? cents((tax / subtotal) * 100) : 0;
    const presentmentSubtotal =
      presentmentTotal !== undefined && presentmentTax !== undefined && taxBehavior === "exclusive"
        ? cents(presentmentTotal - presentmentTax)
        : null;
    const fx = presentmentFx(
      presentmentTotal,
      presentmentCurrency,
      total,
      decimalsAt(body, FM.presentment_total_decimals),
      decimalsAt(body, FM.total_decimals),
      typeof quoteId === "string" ? quoteId : null,
    );

    const sale: SaleEvent = {
      sale_id: saleId,
      provider: NAME,
      product_id: productId,
      amount_usd: subtotal,
      currency: "USD",
      provider_mode: providerMode,
      ts: occurredAt,
      email_hash: hashEmail(email),
      buyer_email: email,
      sale_snapshot: {
        occurred_at: occurredAt,
        time_precision: timePrecision,
        settlement_currency: "USD",
        subtotal_usd: subtotal,
        tax_usd: tax ?? 0,
        total_usd: total,
        usd_total: usdTotal ?? null,
        tax_rate_pct: taxRatePct,
        tax_behavior: typeof taxBehavior === "string" ? taxBehavior : null,
        presentment_currency: presentmentCurrency,
        presentment_subtotal: presentmentSubtotal,
        presentment_tax: presentmentTax ?? null,
        presentment_total: presentmentTotal ?? null,
        // The column is 4 dp; the full interval and any exact rate live in the snapshot, so no digit is lost.
        fx_rate_presentment_per_usd: fx.rate === null ? null : rate4(fx.rate),
        fx_rate_low: fx.low,
        fx_rate_high: fx.high,
        fx_rate_exact: null,
        fx_rate_source: fx.source,
        quote_id: typeof quoteId === "string" ? quoteId : null,
        billing_country: normalizeBillingCountry(billingCountry),
        provider_payment_id: saleId,
      },
    };
    return { ok: true, sale };
  },
};
