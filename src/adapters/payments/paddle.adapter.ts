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
 * Attribution ID path: data.custom_data.reference_id (set by PaddleCheckoutButton)
 *
 * STATUS: PENDING-KYC — adapter is wired and type-checked but cannot be live-tested
 * until the Paddle account KYC is complete. All field paths are from Paddle's official
 * docs (developer.paddle.com). Verify against a real sandbox delivery before go-live.
 */
import { PaymentProviderPort, WebhookParseResult, CheckoutCommand, CheckoutResult, SaleCompletedEvent, RefundIssuedEvent, RefundReversedEvent } from "../../domain/payments/payments.port.ts";
import { z } from "zod";
import { Paddle } from "@paddle/paddle-node-sdk";
import { cleanAttributionId, hashEmail } from "../../../payments/src/provider.ts";
import { GLOBAL } from "../../../payments/src/settings_registry.ts";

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

// Official SDK client (ADR-0086). The signature check never calls the Paddle API, and the client needs no key for it.
// It is built with an empty key so the live API key is not held in this module.
let paddleWebhookClient: Paddle | null = null;

/**
 * True when ANY h1 candidate verifies under the official SDK. Each candidate is
 * checked on its own `ts=<ts>;h1=<candidate>` header because the SDK reads one
 * h1 per header (secret rotation, ADR-0086).
 */
export function verifyPaddleSignature(
  body: string,
  secret: string,
  ts: string,
  h1Candidates: readonly string[]
): boolean {
  paddleWebhookClient ??= new Paddle("");
  for (const h1 of h1Candidates) {
    try {
      // isSignatureValid checks only the signature. unmarshal would also map the
      // payload into SDK entities, which would reject payloads this adapter maps
      // itself (its own Zod schema is the SSOT for field shapes).
      if (paddleWebhookClient.webhooks.isSignatureValid(body, secret, `ts=${ts};h1=${h1}`)) return true;
    } catch {
      // Malformed candidate for the SDK; try the next one.
    }
  }
  return false;
}

export class PaddleAdapter implements PaymentProviderPort {
  readonly providerName = "paddle";

  canHandleWebhook(headers: Record<string, string | string[] | undefined>): boolean {
    return Boolean(headers["paddle-signature"]);
  }

  async parseAndValidateWebhook(headers: Record<string, string | string[] | undefined>, body: string): Promise<WebhookParseResult> {
    const secret = process.env.PADDLE_WEBHOOK_SECRET;
    if (!secret) return { isValid: false, error: "PADDLE_WEBHOOK_SECRET not configured", httpStatus: 500 };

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
    // 64 hex chars (format gate, no silent truncation). Paddle sends multiple
    // h1 values during secret rotation (`ts=..;h1=a;h1=b`). The official SDK
    // reads only ONE h1 per header, so each valid-format candidate is verified
    // on its own header; ANY match passes. Verification is the SDK's
    // (ADR-0086); this adapter only splits the header.
    const candidates = [...sigHeader.matchAll(/h1=([^;]+)/g)]
      .map((match) => match[1].trim())
      .filter((h1) => /^[0-9a-f]{64}$/i.test(h1));
    const verified = verifyPaddleSignature(body, secret, ts, candidates);
    if (!verified) {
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
        try {
          if (!apiKey) throw new Error("PADDLE_API_KEY not configured");
          const resp = await fetch(`${base}/customers/${encodeURIComponent(customerId)}`, {
            headers: { Authorization: `Bearer ${apiKey}` },
            signal: AbortSignal.timeout(GLOBAL.payments.http_timeout_ms)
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
        attributionId: cleanAttributionId(validated.data.custom_data?.reference_id),
        // Paddle's payload carries no live/test field. The environment comes from the verified server environment:
        // each Paddle environment has its own webhook secret, and this adapter already refused a sandbox environment on production.
        providerMode: serverEnv === "production" ? "live" : "sandbox",
        rawPayload: parsedJson
      };
      return { isValid: true, event };

    } catch (e: unknown) {
      // Schema and JSON failures are terminal (400). Anything else is an internal fault: log it and return a
      // retryable 500, so a paid sale is not lost to a transient error (Paddle retries 5xx, stops on 4xx).
      if (e instanceof z.ZodError || e instanceof SyntaxError) {
        const message = e instanceof Error ? e.message : String(e);
        return { isValid: false, error: `Schema validation failed: ${message}`, httpStatus: 400 };
      }
      console.error("[paddle-adapter] internal error after verification; refusing with a retryable 500", e);
      return { isValid: false, error: "Internal Paddle adapter error", httpStatus: 500 };
    }
  }

  async createCheckout(command: CheckoutCommand): Promise<CheckoutResult> {
    return {
      checkoutUrl: `https://paddle.com/checkout/${command.productId}?email=${encodeURIComponent(command.buyerEmail)}`,
      providerName: this.providerName
    };
  }
}
