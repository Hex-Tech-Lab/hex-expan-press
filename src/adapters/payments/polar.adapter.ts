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
import crypto from "node:crypto";
import { z } from "zod";
import { cleanAttributionId, hashEmail, safeEqualBytes } from "../../../payments/src/provider.ts";
import { GLOBAL, paymentProviderSetting } from "../../../payments/src/settings_registry.ts";
import { reportPaymentFault } from "../../../payments/src/fault_reporter.ts";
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

/** The event types this adapter parses (see the Zod schemas above). Non-sale string types are verified and answered 200 ignored. */
const POLAR_EVENT_TYPES: ReadonlySet<string> = new Set(["order.created", "order.paid", "refund.created"]);

/** The top-level `type` of a JSON object body, or null when the body is not an object with a string type. Never throws or reports pre-auth. */
function eventTypeOf(body: string): string | null {
  try {
    const parsed: unknown = JSON.parse(body);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
    const type = (parsed as { type?: unknown }).type;
    return typeof type === "string" ? type : null;
  } catch {
    return null;
  }
}

export class PolarAdapter implements PaymentProviderPort {
  readonly providerName = "polar";

  canHandleWebhook(headers: Record<string, string | string[] | undefined>, body?: string): boolean {
    const standardWebhook = Boolean(headers["webhook-signature"] && headers["webhook-id"] && headers["webhook-timestamp"]);
    if (!standardWebhook) return false;
    // Under ADR 0069 item 6 the endpoint's route picks this provider, and its own secret verifies the delivery. Accept any
    // signed JSON object with a string type so non-sale deliveries reach signature verification instead of unverified 400s.
    if (body === undefined) return true;
    return eventTypeOf(body) !== null;
  }

  async parseAndValidateWebhook(headers: Record<string, string | string[] | undefined>, body: string): Promise<WebhookParseResult> {
    const secret = process.env.POLAR_WEBHOOK_SECRET;
    if (!secret) return { isValid: false, error: "POLAR_WEBHOOK_SECRET not configured", httpStatus: 500 };

    // Standard Webhooks headers are single values. A repeated header arrives as an array: treat it as missing (401),
    // instead of letting a string method throw on it.
    const single = (v: string | string[] | undefined): string => (typeof v === "string" ? v : "");
    const signatureStr = single(headers["webhook-signature"]);
    const id = single(headers["webhook-id"]);
    const ts = single(headers["webhook-timestamp"]);

    if (!signatureStr || !id || !ts) {
      return { isValid: false, error: "Missing Polar Standard Webhook headers (webhook-id, webhook-timestamp, webhook-signature)", httpStatus: 401 };
    }

    // Replay window: Standard Webhooks stamps `webhook-timestamp` in SECONDS.
    // Reject non-integer stamps and anything outside the tolerance BEFORE
    // signature verification so a captured (validly signed) delivery cannot be
    // replayed later.
    const tsSeconds = (typeof ts === "string" && ts.trim().length > 0) ? Number(ts) : NaN;
    if (!Number.isInteger(tsSeconds) || Math.abs(Math.floor(Date.now() / 1000) - tsSeconds) > POLAR_WEBHOOK_TOLERANCE_SECONDS) {
      return { isValid: false, error: `Webhook timestamp outside the ${POLAR_WEBHOOK_TOLERANCE_SECONDS}-second tolerance`, httpStatus: 401 };
    }

    // Polar supports two concurrent key derivations
    const b64part = secret.startsWith("whsec_") ? secret.slice("whsec_".length) : secret;
    const swKey = Buffer.from(b64part, "base64");
    const keys = swKey.length > 0 ? [swKey, Buffer.from(secret, "utf8")] : [Buffer.from(secret, "utf8")];
    const signedContent = `${id}.${ts}.${body}`;
    const expectedSigs = keys.map((key) => crypto.createHmac("sha256", key).update(signedContent).digest());
    const providedSigs = signatureStr.split(" ").map(s => s.trim().replace(/^v1,/, "")).filter(Boolean).map(s => Buffer.from(s, "base64"));

    let valid = false;
    for (const got of providedSigs) {
      for (const exp of expectedSigs) {
        if (safeEqualBytes(got, exp)) { valid = true; break; }
      }
    }
    if (!valid) {
      return { isValid: false, error: "Invalid Polar signature", httpStatus: 401 };
    }

    try {
      const parsedJson = JSON.parse(body) as unknown;
      const rawType =
        typeof parsedJson === "object" && parsedJson !== null && !Array.isArray(parsedJson)
          ? (parsedJson as { type?: unknown }).type
          : undefined;
      if (typeof rawType === "string" && !POLAR_EVENT_TYPES.has(rawType)) {
        reportPaymentFault(new Error(`ignoring non-sale event type=${rawType}`), {
          area: "polar.adapter",
          level: "warning",
          tags: { path: "non_sale_ignored" },
        });
        return {
          isValid: true,
          event: {
            eventType: "ignored",
            providerName: this.providerName,
            reason: `Non-sale event: ${rawType}`,
          },
        };
      }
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
        rawPayload: parsedJson
      };
      return { isValid: true, event };

    } catch (e: unknown) {
      // Only a schema or shape failure is permanent (400). Anything else is an internal error and must
      // stay retryable (500), or a transient bug would become a terminal reject the provider never retries.
      // A body that is not JSON is as permanent as a bad shape: SyntaxError is a 400 too.
      if (e instanceof SyntaxError) {
        // Never echo the parser message: V8 quotes a slice of the signed body, and the handler logs this text.
        reportPaymentFault(new Error("invalid_webhook_json"), { area: "polar.adapter", level: "warning", tags: { path: "schema" } });
        return { isValid: false, error: "Schema validation failed: body is not valid JSON", httpStatus: 400, reported: true };
      }
      if (e instanceof z.ZodError) {
        // Reported with a fixed message. Sentry gets the failing field name (a path, never its value), so triage can see which field failed.
        // PolarWebhookSchema is a union [PolarSaleSchema, PolarRefundSchema], so unwrap invalid_union branch errors before reading path.
        const first = e.issues[0];
        const branchIndex = eventTypeOf(body) === "refund.created" ? 1 : 0;
        const issue =
          first?.code === "invalid_union" && "errors" in first && Array.isArray(first.errors)
            ? (first.errors[branchIndex]?.[0] ?? first)
            : first;
        const field = issue?.path.map(String).join(".") || "unknown";
        reportPaymentFault(new Error("schema_validation_failed"), { area: "polar.adapter", level: "warning", tags: { path: "schema", field } });
        return { isValid: false, error: `Schema validation failed: ${e.message}`, httpStatus: 400, reported: true };
      }
      console.error("[polar-adapter] internal error while parsing a verified delivery:", e);
      return { isValid: false, error: "Internal Polar adapter error", httpStatus: 500 };
    }
  }

  async createCheckout(command: CheckoutCommand): Promise<CheckoutResult> {
    const url = new URL(`https://polar.sh/checkout/${command.productId}`);
    url.searchParams.set("email", command.buyerEmail);
    applyCheckoutUrlTheme(url, paymentProviderSetting(this.providerName)?.theme_param ?? "theme", GLOBAL.branding);
    return {
      checkoutUrl: url.toString(),
      providerName: this.providerName
    };
  }
}
