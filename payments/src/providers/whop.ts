// whop.ts — Whop webhook adapter (sandbox first). Off by default: the registry entry is enabled: false,
// so the webhook route refuses it until the sandbox sale is proven.
//
// SIGNATURE: Standard Webhooks (webhook-id, webhook-timestamp, webhook-signature). Verification is the
// official SDK helper unwrapWebhook from @whop/sdk/helpers. No signature code is written here (ADR 0099, SDK rule).
// The secret is a ws_ string passed verbatim.
//
// PAYLOAD: data is a Payment object (SDK types/Payment.d.ts). Money is a Money object (SDK types/Money.d.ts):
// amount is a major-unit decimal string ("10.26" = ten dollars and 26 cents), currency is lowercase ISO 4217.
// Settlement is USD. The buyer's own currency (any ISO 4217 code, set by the buyer's location) is presentment_*.
//
// SALE AMOUNT: subtotal (pre-tax price), in USD. Whop collects and remits tax as merchant of record, so tax is not revenue.
// SNAPSHOT: every figure as it stood at the moment of sale, including the paid_at instant to the millisecond, so a later
// question about the sale is answered from the record and not from current rates. No selling-country restriction:
// any buyer may purchase; the snapshot records the billing country.
//
// Provider literals (sale event, secret env name, field map) come from the settings registry, with inline
// fallbacks that mirror the committed registry, as the Paddle adapter does.
import { unwrapWebhook, WebhookVerificationError } from "@whop/sdk/helpers";
import type { IncomingHttpHeaders } from "node:http";
import type { CheckoutProvider, ParseResult, ProviderName, SaleEvent } from "../provider.ts";
import { hashEmail, strictAmount } from "../provider.ts";
import { getPath, isAllowedCurrency, paymentProviderSetting } from "../settings_registry.ts";

const NAME: ProviderName = "whop";

const CFG = paymentProviderSetting(NAME);
const SALE_EVENT = String(CFG?.sale_event ?? "payment.succeeded");
const SECRET_ENV = String(CFG?.secret_env ?? "WHOP_SANDBOX_WEBHOOK_SECRET");
const FM = (CFG?.field_map ?? {}) as Record<string, string | undefined>;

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

/** Major-unit amount from a Money object's amount string, or undefined. Bare numbers are refused (not the documented shape). */
function money(body: unknown, amountPath: string | undefined): number | undefined {
  return strictAmount(getPath(body, amountPath));
}

/** Rounds to cents, for derived figures such as the tax rate. */
function cents(value: number): number {
  return Math.round(value * 100) / 100;
}

/** Rounds to 4 decimal places, the precision of Whop's payment quote exchange rate. */
function rate4(value: number): number {
  return Math.round(value * 10000) / 10000;
}

/** Unix seconds from the Standard Webhooks timestamp header. Only plain digits count; anything else is NaN, never a silent 0. */
function unixSeconds(raw: string | undefined): number {
  return raw !== undefined && /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
}

export const whopProvider: CheckoutProvider = {
  name: NAME,
  parseWebhook(headers, rawBody, secret): ParseResult {
    if (!secret) return { ok: false, status: 500, error: `provider not configured: missing ${SECRET_ENV}` };

    const verifyHeaders = standardWebhookHeaders(headers);
    let body: WhopEnvelope;
    try {
      body = unwrapWebhook<WhopEnvelope>(rawBody.toString("utf8"), { headers: verifyHeaders, key: secret });
    } catch (err) {
      const reason = err instanceof WebhookVerificationError ? "invalid webhook signature" : "webhook body could not be verified";
      console.error(`[whop-webhook] rejected delivery: ${reason}`, err instanceof Error ? err.message : err);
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

    if (typeof saleId !== "string" || saleId === "") return { ok: false, status: 400, error: "missing data.id" };
    if (typeof productId !== "string" || productId === "") return { ok: false, status: 400, error: "missing data.product_id" };
    if (subtotal === undefined || subtotal < 0) return { ok: false, status: 400, error: "invalid data.subtotal.amount (Money string expected)" };
    if (total === undefined || total < 0) return { ok: false, status: 400, error: "invalid data.total.amount (Money string expected)" };
    if (subtotalCurrency !== "USD" || totalCurrency !== "USD") {
      return { ok: false, status: 400, error: `settlement must be USD, got subtotal=${subtotalCurrency || "<none>"} total=${totalCurrency || "<none>"}` };
    }
    if (!isAllowedCurrency("USD")) return { ok: false, status: 400, error: "USD not allowed by the currency gate" };
    if (typeof email !== "string" || !email.includes("@")) return { ok: false, status: 400, error: "missing data.customer_email" };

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
      return { ok: false, status: 400, error: "no usable time: data.paid_at and webhook-timestamp are both missing" };
    }

    // Snapshot: every figure the customer could be asked about, as they stood at the moment of sale.
    const taxRatePct = subtotal > 0 && tax !== undefined ? cents((tax / subtotal) * 100) : 0;
    const presentmentSubtotal =
      presentmentTotal !== undefined && presentmentTax !== undefined && taxBehavior === "exclusive"
        ? cents(presentmentTotal - presentmentTax)
        : null;
    // Derived from two cent-rounded amounts, so it is approximate. The exact rate is on the payment quote (quote_id).
    const fxDerived =
      presentmentTotal !== undefined && presentmentCurrency !== null && presentmentCurrency !== "USD" && total > 0
        ? rate4(presentmentTotal / total)
        : null;

    const sale: SaleEvent = {
      sale_id: saleId,
      provider: NAME,
      product_id: productId,
      amount_usd: subtotal,
      currency: "USD",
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
        fx_rate_presentment_per_usd: fxDerived,
        fx_rate_source: fxDerived === null ? null : "derived: presentment_total / total, 4 dp, approximate; exact rate on quote_id",
        quote_id: typeof quoteId === "string" ? quoteId : null,
        billing_country: typeof billingCountry === "string" ? billingCountry.toUpperCase() : null,
        provider_payment_id: saleId,
      },
    };
    return { ok: true, sale };
  },
};
