/**
 * polar.adapter.ts — Polar payment provider adapter
 *
 * Translates Polar's webhook payload into the Universal Language defined in payments.port.ts.
 * This is the SSOT for all Polar-specific field mappings, signature schemes, and event types.
 *
 * ADR: ADR-0050
 *
 * Signature scheme: Standard Webhooks (webhook-id, webhook-timestamp, webhook-signature headers).
 * Polar supports two key derivations concurrently (whsec_-prefixed base64 and legacy UTF-8 HMAC).
 * Amount unit: cents (integer). No conversion needed.
 * Timestamp source: data.created_at (ISO-8601)
 * Email path: data.customer.email
 * Product ID path: data.product_id OR data.product.id
 * Attribution ID path: data.metadata.reference_id
 */
import { webhooks } from "@polar-sh/sdk/2026-10";
import { z } from "zod";
import { cleanAttributionId, hashEmail } from "../../../payments/src/provider.ts";
import { GLOBAL, paymentProviderSetting } from "../../../payments/src/settings_registry.ts";
import { applyCheckoutUrlTheme } from "../../../payments/src/checkout_branding.ts";
import type { PaymentProviderPort, WebhookParseResult, CheckoutCommand, CheckoutResult, SaleCompletedEvent, RefundIssuedEvent } from "../../domain/payments/payments.port.ts";

// --- SSOT Schema (Zod) ---
const PolarSaleSchema = z.object({
  type: z.enum(["order.created", "order.paid"]),
  data: z.object({
    id: z.string().min(1), // an empty sale id would collapse idempotency and ledger lookups onto one key
    product_id: z.string().optional(),
    product: z.object({ id: z.string() }).optional(),
    total_amount: z.number().int().nonnegative(), // cents
    currency: z.string().length(3),
    created_at: z.string().datetime(),
    customer: z.object({ email: z.string().email() }),
    paid: z.boolean().optional(),
    metadata: z.object({ reference_id: z.unknown().optional() }).optional().nullable()
  })
});

// Polar's Refund object always carries order_id and amounts in cents: `amount` is the
// refunded net (Polar caps refunds at the order's net amount, tax excluded) and
// `tax_amount` the tax refunded with it. Polar supports PARTIAL refunds, so both are
// REQUIRED here — a refund whose amount is missing or malformed fails schema
// validation (400) instead of reaching the ledger as an amount-less "full reversal".
// Safe-integer guard (Wave 7.3): refund amounts arrive as JSON numbers — a hostile
// or broken producer can send values beyond Number.MAX_SAFE_INTEGER where cents
// arithmetic silently loses precision. Cap amount and tax_amount individually AND
// their sum (the ledger's totalCents), so every refund value stays exact.
const PolarRefundDataSchema = z
  .object({
    id: z.string().min(1),
    order_id: z.string().min(1),
    amount: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    tax_amount: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    // Only a settled ("succeeded") refund reverses the creator split. Pending, failed and canceled refunds are
    // parsed and surfaced as unsettled, so manual review sees them; they are never applied to the ledger. A status
    // outside this set, or a missing one, fails schema validation (400).
    status: z.enum(["succeeded", "pending", "failed", "canceled"]),
    // Refund currency, so the ledger's mismatch guard can see a cross-currency refund. Absent stays absent: the use
    // case checks currency only when it is present, so a missing field does not reject a real refund.
    currency: z.string().length(3).transform((c) => c.toUpperCase()).optional(),
    created_at: z.string().datetime().optional()
  })
  .refine(
    (d) => d.amount + d.tax_amount <= Number.MAX_SAFE_INTEGER,
    { message: "amount + tax_amount exceeds Number.MAX_SAFE_INTEGER" }
  );
const PolarRefundSchema = z.object({
  type: z.literal("refund.created"),
  data: PolarRefundDataSchema
});

const PolarWebhookSchema = z.union([PolarSaleSchema, PolarRefundSchema]);

// Replay-window tolerance (sharp-edges audit 2026-10-01): a signed webhook
// delivery is only trusted within this many seconds of now; anything outside
// is a captured-then-replayed delivery and fails closed with 401.
export const POLAR_WEBHOOK_TOLERANCE_SECONDS = GLOBAL.payments.webhook_tolerance_seconds;

/**
 * Sandbox or live, from POLAR_ENVIRONMENT. Mirrors paddleServerEnvironment: a production deploy must say
 * "production", and an unset or unknown value returns null, so the sale is refused (SALE_MODE_UNKNOWN) rather than
 * guessed. Polar's webhook payload carries no live/test flag, so the environment comes from configuration.
 */
export function polarServerEnvironment(
  raw: string | undefined = process.env.POLAR_ENVIRONMENT,
  vercelEnv: string | undefined = process.env.VERCEL_ENV
): "sandbox" | "production" | null {
  if (raw !== "sandbox" && raw !== "production") return null;
  if (vercelEnv === "production" && raw !== "production") return null;
  return raw;
}

/** Maps the environment onto the sale's provider mode. Unset means undefined, and the use case refuses the sale. */
export function polarProviderMode(): "live" | "sandbox" | undefined {
  const env = polarServerEnvironment();
  if (env === "production") return "live";
  if (env === "sandbox") return "sandbox";
  return undefined;
}

export class PolarAdapter implements PaymentProviderPort {
  readonly providerName = "polar";

  canHandleWebhook(headers: Record<string, string | string[] | undefined>): boolean {
    return Boolean(headers["webhook-signature"] && headers["webhook-id"] && headers["webhook-timestamp"]);
  }

  async parseAndValidateWebhook(headers: Record<string, string | string[] | undefined>, body: string): Promise<WebhookParseResult> {
    const secret = process.env.POLAR_WEBHOOK_SECRET;
    if (!secret) {
      // A missing secret refuses every Polar delivery: log it so the operator sees the cause, not just a 500.
      console.error("[polar-adapter] POLAR_WEBHOOK_SECRET is not set; refusing the delivery (500, the provider retries)");
      return { isValid: false, error: "POLAR_WEBHOOK_SECRET not configured", httpStatus: 500 };
    }

    // Standard Webhooks headers are single values. A repeated header arrives as an array: treat it as missing (401),
    // instead of letting a string method throw on it.
    const single = (v: string | string[] | undefined): string => (typeof v === "string" ? v : "");
    const signatureStr = single(headers["webhook-signature"]);
    const id = single(headers["webhook-id"]);
    const ts = single(headers["webhook-timestamp"]);

    if (!signatureStr || !id || !ts) {
      return { isValid: false, error: "Missing Polar Standard Webhook headers (webhook-id, webhook-timestamp, webhook-signature)", httpStatus: 401 };
    }

    // The SDK's replay bound is fixed. A registry tolerance above it would be rejected as a bad signature, which hides the
    // real cause: refuse loudly here, naming the setting, instead of answering 401 for every delivery.
    if (POLAR_WEBHOOK_TOLERANCE_SECONDS > GLOBAL.payments.polar_sdk_max_webhook_tolerance_seconds) {
      console.error(`[polar-adapter] webhook_tolerance_seconds=${POLAR_WEBHOOK_TOLERANCE_SECONDS} is above the Polar SDK bound ${GLOBAL.payments.polar_sdk_max_webhook_tolerance_seconds}; refusing the delivery (500, the provider retries)`);
      return { isValid: false, error: "Polar replay tolerance above the SDK bound", httpStatus: 500 };
    }

    // Replay window: Standard Webhooks stamps `webhook-timestamp` in SECONDS.
    // Reject non-integer stamps and anything outside the tolerance BEFORE
    // signature verification so a captured (validly signed) delivery cannot be
    // replayed later.
    const tsSeconds = (typeof ts === "string" && ts.trim().length > 0) ? Number(ts) : NaN;
    if (!Number.isInteger(tsSeconds) || Math.abs(Math.floor(Date.now() / 1000) - tsSeconds) > POLAR_WEBHOOK_TOLERANCE_SECONDS) {
      return { isValid: false, error: `Webhook timestamp outside the ${POLAR_WEBHOOK_TOLERANCE_SECONDS}-second tolerance`, httpStatus: 401 };
    }

    // Signature: the official SDK (@polar-sh/sdk/2026-10, webhooks.validateEvent; 2027-01 failed the Vercel build, see ADR 0088). Its HMAC keys cover both Polar
    // derivations (the whsec_ base64 key and the raw UTF-8 key) and compare in constant time. Its own replay bound is
    // fixed at 300 s, so the registry tolerance checked above stays authoritative and must not exceed 300.
    // Failure split: a bad signature is 401; a verified delivery whose type the SDK does not know is 400 (the same
    // answer the Zod union gave before the switch to the SDK).
    try {
      await webhooks.validateEvent(body, { "webhook-id": id, "webhook-timestamp": ts, "webhook-signature": signatureStr }, secret);
    } catch (e: unknown) {
      // Split by cause, as before the SDK switch: a failed signature is 401; a malformed body or an event type the SDK
      // does not know is a terminal 400; anything else is a transient internal fault and stays retryable (500).
      if (e instanceof webhooks.PolarWebhookVerificationError) {
        return { isValid: false, error: "Invalid Polar signature", httpStatus: 401 };
      }
      // The SDK wraps a JSON parse failure as PolarWebhookError with the SyntaxError as its cause; other causes are internal.
      const malformedBody = e instanceof SyntaxError || (e instanceof webhooks.PolarWebhookError && e.cause instanceof SyntaxError);
      if (e instanceof webhooks.PolarWebhookUnknownTypeError || malformedBody) {
        return { isValid: false, error: "Unsupported or malformed Polar event", httpStatus: 400 };
      }
      console.error("[polar-adapter] transient fault while verifying a delivery:", e);
      return { isValid: false, error: "Internal error verifying Polar delivery", httpStatus: 500 };
    }

    try {
      const parsedJson = JSON.parse(body) as unknown;
      const validated = PolarWebhookSchema.parse(parsedJson);

      if (validated.type === "refund.created") {
        const event: RefundIssuedEvent = {
          eventType: "refund_issued",
          providerName: this.providerName,
          saleId: validated.data.order_id,
          refundId: validated.data.id,
          // Gross refunded = net + tax, comparable to the sale's total_amount (tax-inclusive).
          totalCents: validated.data.amount + validated.data.tax_amount,
          settled: validated.data.status === "succeeded",
          currency: validated.data.currency,
          occurredAt: validated.data.created_at || new Date().toISOString(),
          rawPayload: parsedJson
        };
        return { isValid: true, event };
      }

      // order.created arrives for subscriptions in "pending" (unpaid) state — skip until order.paid
      if (validated.type === "order.created" && !validated.data.paid) {
        return { isValid: true, event: { eventType: "ignored", providerName: this.providerName, reason: "Unpaid order.created — awaiting order.paid" } };
      }

      const productId = validated.data.product_id || validated.data.product?.id;
      if (!productId) return { isValid: false, error: "Missing product_id in Polar payload", httpStatus: 400 };

      const event: SaleCompletedEvent = {
        eventType: "sale_completed",
        providerName: this.providerName,
        saleId: validated.data.id,
        productId,
        totalCents: validated.data.total_amount,
        currency: validated.data.currency.toUpperCase(),
        buyerEmailHash: hashEmail(validated.data.customer.email),
        buyerEmail: validated.data.customer.email,
        occurredAt: validated.data.created_at,
        attributionId: cleanAttributionId(validated.data.metadata?.reference_id),
        providerMode: polarProviderMode(),
        rawPayload: parsedJson
      };
      return { isValid: true, event };

    } catch (e: unknown) {
      // Only a schema or shape failure is permanent (400). Anything else is an internal error and must
      // stay retryable (500), or a transient bug would become a terminal reject the provider never retries.
      // A body that is not JSON is as permanent as a bad shape: SyntaxError is a 400 too.
      if (e instanceof SyntaxError) {
        // Never echo the parser message: V8 quotes a slice of the signed body, and the handler logs this text.
        return { isValid: false, error: "Schema validation failed: body is not valid JSON", httpStatus: 400 };
      }
      if (e instanceof z.ZodError) {
        return { isValid: false, error: `Schema validation failed: ${e.message}`, httpStatus: 400 };
      }
      console.error("[polar-adapter] internal error while parsing a verified delivery:", e);
      return { isValid: false, error: "Internal Polar adapter error", httpStatus: 500 };
    }
  }

  async createCheckout(command: CheckoutCommand): Promise<CheckoutResult> {
    const url = new URL(`${GLOBAL.endpoints.polar_checkout_base}/${command.productId}`);
    url.searchParams.set("email", command.buyerEmail);
    applyCheckoutUrlTheme(url, paymentProviderSetting(this.providerName)?.theme_param ?? "theme", GLOBAL.branding);
    return {
      checkoutUrl: url.toString(),
      providerName: this.providerName
    };
  }
}
