/**
 * paddle.adapter.ts — Paddle Billing provider adapter
 *
 * Environment isolation: each Paddle environment has its own webhook secret
 * and its own price ids; a sandbox-signed event fails the production secret,
 * and a sandbox price id is absent from the production PADDLE_PRICE_MAP.
 *
 * SSOT for all Paddle-specific field mappings, signature schemes, and event types.
 * ADR: ADR-0050
 *
 * Signature scheme: `Paddle-Signature: ts=<unix-seconds>;h1=<hmac-sha256-hex>`
 *   HMAC target = `<ts>:<raw-body>`
 *   h1 must be exactly 64 hex chars; multiple h1 values (secret rotation)
 *   are accepted when ANY valid-format one matches. Timestamp freshness is
 *   enforced BEFORE HMAC verification (registry tolerance, fail-closed).
 * Amount unit: cents (integer) in details.totals.total
 * Timestamp source: data.changed_at (ISO-8601)
 * Email path: data.custom_data.email
 * Product ID path: mapped server-side via PADDLE_PRICE_MAP (items[].price.id)
 * Attribution ID path: data.custom_data[paddle.overlay.order_ref_key] (order_ref); the legacy reference_id is the fallback.
 * Buyer consent path: data.custom_data[paddle.overlay.buyer_consent_key] ("true" / "false"). Buyer-supplied: recorded on the order.
 *
 * STATUS: PENDING-KYC — adapter is wired and type-checked but cannot be live-tested
 * until the Paddle account KYC is complete. All field paths are from Paddle's official
 * docs (developer.paddle.com). Verify against a real sandbox delivery before go-live.
 */
import { PaymentProviderPort, WebhookParseResult, CheckoutCommand, CheckoutResult, SaleCompletedEvent, RefundIssuedEvent, RefundReversedEvent } from "../../domain/payments/payments.port.ts";
import { z } from "zod";
import crypto from "crypto";
import { cleanAttributionId, hashEmail } from "../../../payments/src/provider.ts";
import { GLOBAL } from "../../../payments/src/settings_registry.ts";
import { budgetLeftMs } from "../../../payments/src/webhook_budget.ts";
import { parseBuyerConsent } from "./buyer_consent.ts";

// Minimal schema to inspect event_type before strict validation
const MinimalPaddleEventSchema = z.object({
  event_type: z.string(),
});

// --- SSOT Schema (Zod) ---
const PaddleWebhookSchema = z.object({
  event_type: z.string(),
  data: z.object({
    id: z.string(),
    currency_code: z.string().length(3).nullish(),
    // adjustment.* (refunds / chargebacks)
    action: z.string().nullish(),
    status: z.string().nullish(),
    transaction_id: z.string().nullish(),
    totals: z.object({ total: z.string() }).nullish(),
    created_at: z.string().datetime().nullish(),
    updated_at: z.string().datetime().nullish(),
    details: z.object({
      totals: z.object({
        total: z.string() // Paddle returns total as a string number of cents
      }).nullish()
    }).nullish(),
    custom_data: z.object({
      product_id: z.string().nullish(),
      email: z.string().email().nullish(),
      reference_id: z.unknown().optional() // buyer-controlled attribution: never fails parsing; cleanAttributionId drops bad shapes
    }).nullish(),
    changed_at: z.string().datetime().nullish(),
    customer_id: z.string().nullish(),
    // transaction.* items carry price{id}; adjustment.* items are {item_id, type, amount, ...} with
    // NO price, so price is optional here and required only on the sale path below.
    items: z.array(
      z.object({
        price: z.object({
          id: z.string()
        }).passthrough().nullish()
      }).passthrough()
    ).nullish()
  })
});

export const PADDLE_WEBHOOK_TOLERANCE_SECONDS = GLOBAL.payments.webhook_tolerance_seconds;

/** The raw custom_data object as Paddle sent it. The zod schema strips keys it does not name, so the overlay's keys are read here. */
function rawCustomData(body: unknown): Record<string, unknown> {
  const custom = (body as { data?: { custom_data?: unknown } } | null)?.data?.custom_data;
  return custom !== null && typeof custom === "object" && !Array.isArray(custom) ? (custom as Record<string, unknown>) : {};
}

export function loadPaddlePriceMap(
  raw: string | undefined = process.env.PADDLE_PRICE_MAP
): Record<string, string> | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const result: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v !== "string") return null;
      result[k] = v;
    }
    return result;
  } catch {
    return null;
  }
}

export function paddleServerEnvironment(
  raw: string | undefined = process.env.PADDLE_ENVIRONMENT,
  vercelEnv: string | undefined = process.env.VERCEL_ENV
): "sandbox" | "production" | null {
  if (raw !== "sandbox" && raw !== "production") {
    return null;
  }
  if (vercelEnv === "production" && raw !== "production") {
    return null;
  }
  return raw;
}

export class PaddleAdapter implements PaymentProviderPort {
  readonly providerName = "paddle";

  canHandleWebhook(headers: Record<string, string | string[] | undefined>): boolean {
    return Boolean(headers["paddle-signature"]);
  }

  async parseAndValidateWebhook(
    headers: Record<string, string | string[] | undefined>,
    body: string,
    options?: { deadlineAt?: number },
  ): Promise<WebhookParseResult> {
    const secret = process.env.PADDLE_WEBHOOK_SECRET;
    if (!secret) {
      // A missing secret refuses every Paddle delivery: log it so the operator sees the cause, not just a 500.
      console.error("[paddle-adapter] PADDLE_WEBHOOK_SECRET is not set; refusing the delivery (500, the provider retries)");
      return { isValid: false, error: "PADDLE_WEBHOOK_SECRET not configured", httpStatus: 500 };
    }

    const serverEnv = paddleServerEnvironment();
    if (!serverEnv) {
      return { isValid: false, error: "PADDLE_ENVIRONMENT missing, unknown, or sandbox in production", httpStatus: 500 };
    }

    const sigHeader = headers["paddle-signature"] as string;
    if (!sigHeader) return { isValid: false, error: "Missing paddle-signature header", httpStatus: 401 };

    const tsMatch = sigHeader.match(/(?:^|;)\s*ts=([^;]+)/);
    if (!tsMatch || !/h1=/.test(sigHeader)) {
      return { isValid: false, error: "Malformed paddle-signature header (expected ts=...;h1=...)", httpStatus: 401 };
    }

    // Freshness BEFORE HMAC: a non-integer or stale ts never reaches signature
    // verification (replay-window fail-closed).
    const ts = tsMatch[1].trim();
    const tsSeconds = Number(ts);
    if (!Number.isInteger(tsSeconds) || Math.abs(Math.floor(Date.now() / 1000) - tsSeconds) > PADDLE_WEBHOOK_TOLERANCE_SECONDS) {
      return { isValid: false, error: `Webhook timestamp outside the ${PADDLE_WEBHOOK_TOLERANCE_SECONDS}-second tolerance`, httpStatus: 401 };
    }

    // h1 candidates: capture up to the next ';' or end, then require exactly
    // 64 hex chars (Buffer.from(hex) silently truncates junk). Paddle sends
    // multiple h1 values during secret rotation (`ts=..;h1=a;h1=b`) — accept
    // when ANY valid-format candidate matches, compared constant-time.
    const expectedSig = crypto.createHmac("sha256", secret).update(`${ts}:${body}`, "utf8").digest("hex");
    const sigBufExpected = Buffer.from(expectedSig, "hex");
    let signatureValid = false;
    for (const match of sigHeader.matchAll(/h1=([^;]+)/g)) {
      const provided = match[1].trim();
      if (!/^[0-9a-f]{64}$/i.test(provided)) continue;
      const sigBufProvided = Buffer.from(provided, "hex");
      if (crypto.timingSafeEqual(sigBufProvided, sigBufExpected)) {
        signatureValid = true;
        break;
      }
    }
    if (!signatureValid) {
      return { isValid: false, error: "Invalid Paddle signature", httpStatus: 401 };
    }

    try {
      const parsedJson = JSON.parse(body) as unknown;

      // Event types other than transaction.completed, adjustment.created, and adjustment.updated
      // must return {isValid: true, event: {eventType: "ignored"}} BEFORE strict validation.
      const minimal = MinimalPaddleEventSchema.safeParse(parsedJson);
      if (minimal.success) {
        const evType = minimal.data.event_type;
        if (evType !== "transaction.completed" && evType !== "adjustment.created" && evType !== "adjustment.updated") {
          return {
            isValid: true,
            event: {
              eventType: "ignored",
              providerName: this.providerName,
              reason: `Non-sale event: ${evType}`,
            },
          };
        }
      }

      const validated = PaddleWebhookSchema.parse(parsedJson);

      // Currency: pass currency_code through; the use case compares it with the product/sale.
      // Sales and approved adjustments without it are refused below, never booked as a default.
      const currency = validated.data.currency_code?.toUpperCase();

      // Refunds and chargebacks arrive as adjustments (audit F3, 2026-10-02; won disputes ADR-0050).
      // Only an approved adjustment has moved money; pending/rejected ones are ignored.
      if (
        (validated.event_type === "adjustment.created" || validated.event_type === "adjustment.updated") &&
        (validated.data.action === "refund" || validated.data.action === "chargeback" || validated.data.action === "chargeback_reverse")
      ) {
        if (validated.data.status !== "approved") {
          return { isValid: true, event: { eventType: "ignored", providerName: this.providerName, reason: `Adjustment ${validated.data.action} status=${validated.data.status ?? "unknown"}` } };
        }
        if (!validated.data.transaction_id || !validated.data.totals) {
          return { isValid: false, error: "Paddle adjustment missing transaction_id or totals", httpStatus: 400 };
        }
        if (!currency) {
          return { isValid: false, error: "Paddle adjustment missing currency_code", httpStatus: 400 };
        }
        const adjustmentCents = Number(validated.data.totals.total);
        if (!Number.isSafeInteger(adjustmentCents) || adjustmentCents < 0) {
          return { isValid: false, error: "Paddle adjustment total is not integer cents", httpStatus: 400 };
        }

        if (validated.data.action === "chargeback_reverse") {
          const event: RefundReversedEvent = {
            eventType: "refund_reversed",
            providerName: this.providerName,
            saleId: validated.data.transaction_id,
            refundId: validated.data.id,
            providerAdjustmentId: validated.data.id,
            totalCents: adjustmentCents,
            currency,
            occurredAt: validated.data.updated_at || validated.data.created_at || new Date().toISOString(),
            rawPayload: parsedJson,
          };
          return { isValid: true, event };
        }

        const event: RefundIssuedEvent = {
          eventType: "refund_issued",
          providerName: this.providerName,
          saleId: validated.data.transaction_id,
          refundId: validated.data.id,
          providerAdjustmentId: validated.data.id,
          totalCents: adjustmentCents,
          currency,
          occurredAt: validated.data.updated_at || validated.data.created_at || new Date().toISOString(),
          rawPayload: parsedJson
        };
        return { isValid: true, event };
      }

      if (validated.event_type !== "transaction.completed") {
        return { isValid: true, event: { eventType: "ignored", providerName: this.providerName, reason: `Non-sale event: ${validated.event_type}` } };
      }

      if (!currency) {
        return { isValid: false, error: "Paddle transaction missing currency_code", httpStatus: 400 };
      }

      const priceMap = loadPaddlePriceMap();
      if (priceMap === null) {
        return { isValid: false, error: "PADDLE_PRICE_MAP not configured", httpStatus: 500 };
      }

      const items = validated.data.items ?? [];
      if (items.length === 0) {
        return { isValid: false, error: "Unknown Paddle price", httpStatus: 400 };
      }

      const mappedProducts: string[] = [];
      for (const item of items) {
        const priceId = item.price?.id;
        if (!priceId) {
          console.error(`[paddle.adapter] transaction item without price transaction_id=${validated.data.id}`);
          return { isValid: false, error: "Paddle transaction item missing price", httpStatus: 400 };
        }
        // Own-property lookup only: a price id like "constructor" must not resolve via Object.prototype.
        const mapped = Object.hasOwn(priceMap, priceId) ? priceMap[priceId] : undefined;
        if (typeof mapped !== "string" || mapped === "") {
          // 503 (not 400): Paddle stops retrying on 4xx, so a momentarily
          // out-of-sync PADDLE_PRICE_MAP must not lose a real sale.
          console.error(`[paddle.adapter] unmapped Paddle price id=${priceId} transaction_id=${validated.data.id}`);
          return { isValid: false, error: "Unknown Paddle price (PADDLE_PRICE_MAP out of sync?) — retry", httpStatus: 503 };
        }
        mappedProducts.push(mapped);
      }

      const distinctProducts = Array.from(new Set(mappedProducts));
      if (distinctProducts.length > 1) {
        return { isValid: false, error: "Mixed products in one transaction", httpStatus: 400 };
      }

      const productId = distinctProducts[0];
      const customProductId = validated.data.custom_data?.product_id;
      if (customProductId != null && customProductId !== productId) {
        return { isValid: false, error: "custom_data.product_id does not match the paid price", httpStatus: 400 };
      }

      let email = validated.data.custom_data?.email;
      if (!email) {
        // Buyers type their email INTO the Paddle overlay, so custom_data.email
        // is usually absent — resolve it from the Paddle customer record.
        // Only verified payloads reach this lookup (signature + freshness passed).
        const customerId = validated.data.customer_id;
        if (!customerId) {
          return { isValid: false, error: "Missing custom_data.email in Paddle payload", httpStatus: 400 };
        }
        const base =
          serverEnv === "production"
            ? GLOBAL.payments.paddle.api_base.production
            : GLOBAL.payments.paddle.api_base.sandbox;
        const apiKey = process.env.PADDLE_API_KEY;
        // The lookup takes only the time left in this request's budget (payments.webhook_total_budget_ms); with no deadline
        // from the caller it keeps the call-level timeout.
        const lookupMs = options?.deadlineAt === undefined ? GLOBAL.payments.http_timeout_ms : budgetLeftMs(options.deadlineAt);
        try {
          if (lookupMs <= 0) throw new Error("webhook budget exhausted before the customer email lookup");
          if (!apiKey) throw new Error("PADDLE_API_KEY not configured");
          const resp = await fetch(`${base}/customers/${encodeURIComponent(customerId)}`, {
            headers: { Authorization: `Bearer ${apiKey}` },
            signal: AbortSignal.timeout(lookupMs)
          });
          const fetched = ((await resp.json()) as { data?: { email?: unknown } }).data;
          if (typeof fetched?.email === "string" && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(fetched.email)) {
            email = fetched.email;
          }
        } catch (err) {
          // fall through — the !email branch below answers 503; keep the cause for the operator
          console.error(`[paddle.adapter] customer email lookup error customer_id=${customerId}:`, err instanceof Error ? err.message : err);
        }
        if (!email) {
          console.error(`[paddle.adapter] customer email lookup failed customer_id=${customerId} env=${serverEnv}`);
          return { isValid: false, error: "Could not resolve buyer email from Paddle", httpStatus: 503 };
        }
      }

      // Paddle total is a string of integer cents
      const rawTotal = validated.data.details?.totals?.total;
      const totalCents = rawTotal !== undefined && rawTotal !== null && /^\d+$/.test(rawTotal) ? Number(rawTotal) : NaN;
      if (!Number.isSafeInteger(totalCents) || totalCents < 0) {
        console.error(`[paddle.adapter] transaction missing totals id=${validated.data.id}`);
        return { isValid: false, error: "Paddle transaction missing totals", httpStatus: 400 };
      }

      const overlay = GLOBAL.payments.paddle.overlay;
      const rawCustom = rawCustomData(parsedJson);
      const event: SaleCompletedEvent = {
        eventType: "sale_completed",
        providerName: this.providerName,
        saleId: validated.data.id,
        productId,
        totalCents,
        currency,
        buyerEmailHash: hashEmail(email),
        buyerEmail: email,
        occurredAt: validated.data.changed_at || new Date().toISOString(),
        // order_ref leads (the overlay's key); a value that is not a clean id falls through to the legacy reference_id.
        attributionId: [rawCustom[overlay.order_ref_key], validated.data.custom_data?.reference_id].map(cleanAttributionId).find((v) => v !== undefined),
        buyerEmailConsent: parseBuyerConsent(rawCustom[overlay.buyer_consent_key], {
          key: overlay.buyer_consent_key,
          transactionId: validated.data.id,
        }),
        // Paddle's payload carries no live/test field. The environment comes from the verified server environment:
        // each Paddle environment has its own webhook secret, and this adapter already refused a sandbox environment on production.
        providerMode: serverEnv === "production" ? "live" : "sandbox",
        rawPayload: parsedJson
      };
      return { isValid: true, event };

    } catch (e: unknown) {
      // Only a schema or shape failure is permanent (400). Anything else is an internal error and must stay retryable
      // (500), or a transient bug would become a terminal reject Paddle never retries. Mirrors the Polar adapter.
      if (e instanceof SyntaxError) {
        // Never echo the parser message: V8 quotes a slice of the signed body.
        return { isValid: false, error: "Schema validation failed: body is not valid JSON", httpStatus: 400 };
      }
      if (e instanceof z.ZodError) {
        return { isValid: false, error: `Schema validation failed: ${e.message}`, httpStatus: 400 };
      }
      // Error name only: the message can carry buyer data (the handler logs the same way).
      console.error("[paddle-adapter] internal error while parsing a verified delivery:", e instanceof Error ? e.name : "unknown");
      return { isValid: false, error: "Internal Paddle adapter error", httpStatus: 500 };
    }
  }

  async createCheckout(command: CheckoutCommand): Promise<CheckoutResult> {
    return {
      checkoutUrl: `${GLOBAL.endpoints.paddle_checkout_base}/${command.productId}?email=${encodeURIComponent(command.buyerEmail)}`,
      providerName: this.providerName
    };
  }
}
