import type { IncomingHttpHeaders } from "node:http";
import type { CheckoutProvider, ParseResult, ProviderName } from "../provider.ts";
import { hashEmail, hmacSha256Hex, safeEqualHex, strictAmount } from "../provider.ts";
import { getPath, isAllowedCurrency, paymentProviderSetting, sandboxSalesAllowed } from "../settings_registry.ts";

const NAME: ProviderName = "fungies";

const CFG = paymentProviderSetting(NAME);
const SIG_HEADER = String(CFG?.signature_header ?? "x-fngs-signature").toLowerCase();
const SALE_EVENTS: string[] = Array.isArray(CFG?.sale_events) && CFG.sale_events.length > 0
  ? CFG.sale_events.map(String)
  : ["payment_success"];
const SECRET_ENV = String(CFG?.secret_env ?? "FUNGIES_WEBHOOK_SECRET");
const FM = (CFG?.field_map ?? {}) as Record<string, string | undefined>;

const SIG_PREFIX = "sha256_";
const CUSTOM_FIELD_KEY = String(FM.custom_fields_product_id ?? "product_id");

function signatureValid(secret: string, headers: IncomingHttpHeaders, rawBody: Buffer): boolean {
  const provided = headers[SIG_HEADER];
  if (typeof provided !== "string" || !provided) return false;
  const trimmed = provided.trim();
  const bare = trimmed.startsWith(SIG_PREFIX) ? trimmed.slice(SIG_PREFIX.length) : trimmed;
  return safeEqualHex(hmacSha256Hex(secret, rawBody), bare);
}

function firstDefined(...vals: unknown[]): unknown {
  for (const v of vals) if (v !== undefined && v !== null) return v;
  return undefined;
}

function isoTs(...vals: unknown[]): string {
  for (const v of vals) {
    if (typeof v === "number" && Number.isFinite(v)) return new Date(v).toISOString();
    if (typeof v === "string" && v !== "" && !Number.isNaN(Date.parse(v))) return v;
  }
  return new Date().toISOString();
}

const ATTRIBUTION_FIELD_KEY = String(FM.custom_fields_attribution_id ?? "attribution_id");

// Our own canonical attribution ID (added 2026-09-18) — see field_map.attribution_id /
// attribution_note in data/settings/providers.json. Server-side extraction only; client-side
// checkout-link wiring to actually SET this Fungies Custom Field is not yet built (Fungies
// custom fields are configured per-checkout-link in their dashboard/API, not a raw URL param).
function resolveAttributionId(items: unknown[]): string | undefined {
  for (const item of items) {
    const cf = item && typeof item === "object" ? (item as Record<string, unknown>).customFields : undefined;
    if (cf && typeof cf === "object" && !Array.isArray(cf)) {
      const v = (cf as Record<string, unknown>)[ATTRIBUTION_FIELD_KEY];
      if (typeof v === "string" && v.trim() !== "") return v;
    }
  }
  return undefined;
}

function resolveProductId(body: unknown, items: unknown[]): unknown {
  for (const item of items) {
    const cf = item && typeof item === "object" ? (item as Record<string, unknown>).customFields : undefined;
    if (cf && typeof cf === "object" && !Array.isArray(cf)) {
      const v = (cf as Record<string, unknown>)[CUSTOM_FIELD_KEY];
      if (typeof v === "string" && v.trim() !== "") return v;
    }
  }
  for (const item of items) {
    const prod = item && typeof item === "object" ? (item as Record<string, unknown>).product : undefined;
    const internal = prod && typeof prod === "object" ? (prod as Record<string, unknown>).internalId : undefined;
    if (typeof internal === "string" && internal.trim() !== "") return internal;
  }
  for (const item of items) {
    const prod = item && typeof item === "object" ? (item as Record<string, unknown>).product : undefined;
    const pid = prod && typeof prod === "object" ? (prod as Record<string, unknown>).id : undefined;
    if (typeof pid === "string" && pid.trim() !== "") return pid;
  }
  return undefined;
}

function currencyDecimalsOf(...vals: unknown[]): number {
  for (const v of vals) {
    if (typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= 8) return v;
  }
  return 2;
}

export const fungiesProvider: CheckoutProvider = {
  name: NAME,
  parseWebhook(headers, rawBody, secret): ParseResult {
    if (!secret) return { ok: false, status: 500, error: `provider not configured: missing ${SECRET_ENV}` };
    const sig = headers[SIG_HEADER];
    if (typeof sig !== "string" || !sig) return { ok: false, status: 401, error: `missing ${SIG_HEADER} header` };
    if (!signatureValid(secret, headers, rawBody)) {
      return { ok: false, status: 401, error: "invalid signature" };
    }

    let body: Record<string, unknown> | null;
    try {
      body = JSON.parse(rawBody.toString("utf8")) as Record<string, unknown>;
    } catch {
      return { ok: false, status: 400, error: "invalid JSON body" };
    }

    const eventName = body?.type;
    const eventId = typeof body?.id === "string" && body.id !== "" ? body.id : "<none>";
    // Sandbox SALE events are recorded only on a Vercel preview deploy connected to the test Supabase project,
    // tagged provider_mode "sandbox" (founder decision, option B). Production, non-test DBs, and unset VERCEL_ENV keep the refusal.
    // Refunds with testMode:true stay refused on every env: the refund output carries no provider mode, so a sandbox refund would have no mode gate.
    const sandboxSaleOnPreview =
      body?.testMode === true && sandboxSalesAllowed() && SALE_EVENTS.includes(eventName as string);
    if (body?.testMode === true && !sandboxSaleOnPreview) {
      return {
        ok: false,
        status: 202,
        error: `testMode — not recorded (sandbox event type=${eventName ?? "<none>"} id=${eventId}; production secret must never record sandbox events)`,
      };
    }
    if (eventName === "payment_refunded") {
      // Fungies' payment_refunded payload carries no refunded-amount field (the field_map in
      // data/settings/providers.json maps only data.payment.value — the ORIGINAL sale gross,
      // not the refunded portion), so full vs partial cannot be verified here. As a pure
      // translator, this provider emits a refund with amount_unverifiable=true; the ENGINE
      // (process_billing_webhook) routes it to manual review. No DB writes here.
      const data = (body?.data ?? {}) as Record<string, unknown>;
      const payment = data?.payment as Record<string, unknown> | undefined;
      const order = data?.order as Record<string, unknown> | undefined;
      const saleId = String(getPath(body, FM.sale_id) ?? payment?.id ?? order?.id ?? "");
      if (!saleId) {
        return {
          ok: false,
          status: 400,
          error: "payment_refunded missing data.payment.id — refund cannot be linked to a recorded sale",
        };
      }
      const ts = isoTs(firstDefined(getPath(body, FM.ts_ms), payment?.createdAt, order?.createdAt));
      return {
        ok: true,
        refund: { provider: NAME, sale_id: saleId, ts, amount_unverifiable: true },
      };
    }
    if (!SALE_EVENTS.includes(eventName as string)) {
      return { ok: false, status: 202, error: `ignored non-sale event: ${eventName ?? "<none>"}` };
    }

    const data = (body?.data ?? {}) as Record<string, unknown>;
    const items: Record<string, unknown>[] = Array.isArray(data.items) ? (data.items as Record<string, unknown>[]) : [];
    const payment = data.payment as Record<string, unknown> | undefined;
    const order = data.order as Record<string, unknown> | undefined;

    const productId = resolveProductId(body, items);
    const totalMinor = strictAmount(getPath(body, FM.total_cents) ?? payment?.value ?? order?.value);
    const currency = String(getPath(body, FM.currency) ?? payment?.currency ?? order?.currency ?? items[0]?.currency ?? "").toUpperCase();
    const saleId = String(getPath(body, FM.sale_id) ?? payment?.id ?? order?.id ?? "");
    const rawTs = firstDefined(getPath(body, FM.ts_ms), payment?.createdAt, order?.createdAt);
    const ts = isoTs(rawTs);
    const user = data.user as Record<string, unknown> | undefined;
    const customer = data.customer as Record<string, unknown> | undefined;
    const email = getPath(body, FM.email) ?? user?.email ?? customer?.email;
    const decimals = currencyDecimalsOf(payment?.currencyDecimals, order?.currencyDecimals);
    const attributionId = resolveAttributionId(items);
    // Only an explicit testMode:false is a live sale; a preview-recorded testMode:true sale is a sandbox sale; an absent flag stays unset (refused by the engine).
    const providerMode = body?.testMode === false ? ("live" as const) : sandboxSaleOnPreview ? ("sandbox" as const) : undefined;

    if (!productId) return { ok: false, status: 400, error: "missing product identity (items[].customFields / product.internalId / product.id)" };
    if (!saleId) return { ok: false, status: 400, error: "missing data.payment.id (sale identity)" };
    if (totalMinor === undefined || totalMinor < 0) return { ok: false, status: 400, error: "invalid payment value (data.payment.value)" };
    if (!currency) return { ok: false, status: 400, error: "missing currency" };
    if (!isAllowedCurrency(currency)) return { ok: false, status: 400, error: `unsupported currency: ${currency}` };
    if (typeof email !== "string" || !email.includes("@")) return { ok: false, status: 400, error: "missing buyer email (data.user.email)" };

    return {
      ok: true,
      sale: {
        sale_id: saleId,
        provider: NAME,
        product_id: String(productId),
        currency,
        amount_usd: Math.round(totalMinor) / 10 ** decimals,
        ts,
        email_hash: hashEmail(email),
        buyer_email: email,
        ...(attributionId ? { attribution_id: attributionId } : {}),
        ...(providerMode ? { provider_mode: providerMode } : {}),
      },
    };
  },
};
