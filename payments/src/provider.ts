// provider.ts — provider-agnostic checkout/webhook adapter interface for the payments layer.
// MOR (merchant of record) handles tax/VAT. For manual-payout providers (Lemon Squeezy, Payhip)
// our only job on a webhook is: verify -> parse -> append sale record.
import type { IncomingHttpHeaders } from "node:http";
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { ProviderMode } from "../../src/domain/payments/payments.port.ts";
import type { DEFAULT_PAYMENT_PROVIDERS } from "./settings_registry.ts";

export type ProviderName = keyof typeof DEFAULT_PAYMENT_PROVIDERS;

export interface SaleEvent {
  sale_id: string;
  provider: ProviderName;
  product_id: string;
  amount_usd: number;
  // ISO 4217, uppercase, already checked against the allowed-currency gate. Optional only for
  // providers outside the legacy wrapper; the wrapper refuses a sale without it.
  currency?: string;
  ts: string; // ISO-8601, provider event time when available
  email_hash: string; // sha256 hex of lowercased/trimmed buyer email; the raw email goes only to sale_contacts
  // Transient, for the receipt and download-link email only. Never persisted; the ledger keeps email_hash.
  buyer_email?: string;
  // Our own canonical cross-provider attribution ID (added 2026-09-18) — generated client-side
  // (payments/bake_checkout.ts's attribution-capture script), NOT provider-owned. Threaded
  // through whichever custom-data/metadata mechanism each provider supports, extracted back out
  // in that provider's parseWebhook. This is what makes attribution joinable across a
  // multi-provider cascade (Polar today; Paddle/LemonSqueezy/Fungies field_map entries added,
  // client-side checkout-link wiring for those three NOT yet built — see
  // data/intel/canonical_attribution_id_2026-09-18.md). Optional: absent on providers where no
  // passthrough mechanism is wired yet, or on direct/organic sales with no captured source.
  attribution_id?: string;
  // The mode of the credential that verified the delivery (credential_mode.ts), never a payload flag. Absent when the
  // credential's name carries no mode: the sale is then refused (fail closed) before it is recorded.
  provider_mode?: ProviderMode;
  // Full historical snapshot of the transaction at the moment of sale (amounts, tax rate, FX, billing country).
  // Recorded so any later question about the sale can be answered from the record, not from current rates.
  sale_snapshot?: Record<string, string | number | boolean | null>;
}

export interface RefundEvent {
  provider: ProviderName;
  sale_id: string;
  ts: string;
  // provider cannot report the refunded amount; the engine routes it to manual review
  amount_unverifiable?: true;
}

export type ParseResult =
  | { ok: true; sale: SaleEvent }
  | { ok: true; refund: RefundEvent }
  | { ok: true; batch: ({ sale: SaleEvent } | { refund: RefundEvent })[] }
  // reported: this refusal's Sentry event was already sent.
  | { ok: false; status: number; error: string; reported?: true };

export interface CheckoutProvider {
  name: ProviderName;
  /**
   * Verify the webhook signature, then parse the raw body into a SaleEvent.
   * MUST read only the raw bytes (Buffer) for signature computation — never a re-serialized object.
   * Returns a rejected ParseResult (with an HTTP status to reply) on anything that must not be recorded.
   * `mode` is the mode of the credential `secret` came from; undefined when its name carries none.
   */
  parseWebhook(headers: IncomingHttpHeaders, rawBody: Buffer, secret: string | undefined, mode?: ProviderMode): ParseResult;
  /**
   * Optional. True only when the body is this provider's delivery. Used where the signature header alone cannot tell
   * providers apart (for example Standard Webhooks, which Whop and Polar both use). Without it, the header decides.
   */
  claimsWebhook?(rawBody: string): boolean;
}

// Attribution labels are buyer-controlled (set client-side at checkout), so the
// webhook keeps only the canonical <src>[:<dub_id>] shape the storefront emits
// (web/src/lib/attribution.ts) and drops anything else — never rejects: a bad
// label must not cost a paid sale.
const ATTRIBUTION_ID_RE = /^[A-Za-z0-9_.-]{1,64}(:[A-Za-z0-9_.-]{1,64})?$/;

export function cleanAttributionId(raw: unknown): string | undefined {
  return typeof raw === "string" && ATTRIBUTION_ID_RE.test(raw) ? raw : undefined;
}

// Optional minus, digits, optional fraction. No sign "+", no exponent, no hex/binary/octal
// prefix, no thousands separator, no surrounding whitespace.
const PLAIN_DECIMAL_RE = /^-?\d+(\.\d+)?$/;

/**
 * A raw provider amount as a finite number, or undefined when it is absent, null, blank,
 * non-numeric or not a number/string. A string must be a plain decimal: Number() would read
 * "0x10" as 16 and "1e3" as 1000. Never coerces null or "" to 0 (a $0 sale) and never
 * yields NaN (which slips past `<`/`!==` amount guards).
 */
export function strictAmount(raw: unknown): number | undefined {
  if (typeof raw === "number") return Number.isFinite(raw) ? raw : undefined;
  if (typeof raw === "string" && PLAIN_DECIMAL_RE.test(raw)) return Number(raw);
  return undefined;
}

export function hashEmail(email: string): string {
  return createHash("sha256").update(email.trim().toLowerCase()).digest("hex");
}

/** Rounds to 4 decimal places: the precision of the sale snapshot's exchange-rate column (numeric(14,4)). */
export function rate4(value: number): number {
  // Shift by four decimal places on the number's own decimal text, so a half-way value such as 1.00005 rounds up (1.0001):
  // value * 10000 in binary float gives 10000.499… and rounds down. A value printed in exponent form falls back to the multiply.
  const shifted = Number(`${value}e4`);
  const scaled = Number.isFinite(shifted) ? shifted : value * 10000;
  return Math.round(scaled) / 10000;
}

/** The most fractional digits a presentment amount string may carry. Whop's schema refuses a longer amount as malformed (400).
 *  This does not bound Money.decimals: an invalid decimals value omits the FX rounding bounds only. */
export const MAX_MONEY_DECIMALS = 8;

// The largest value each numeric column in payment_sale_snapshots holds (migration 20261203153130). The schema in
// sale_snapshot.ts and the adapters refuse or record against these. The parity test derives them from the migration.
export const NUMERIC_12_2_MAX = 9_999_999_999.99;
export const NUMERIC_14_2_MAX = 999_999_999_999.99;
export const NUMERIC_14_4_MAX = 9_999_999_999.9999;
// Presentment amounts are numeric(15,3) since 20261213120000: three decimals hold every common minor unit (KWD, BHD, OMR, JOD).
export const NUMERIC_15_3_MAX = 999_999_999_999.999;

export function hmacSha256Hex(secret: string, body: Buffer): string {
  return createHmac("sha256", secret).update(body).digest("hex");
}

/** Constant-time compare of two byte buffers; an empty or length-mismatched pair is false without a timing compare. */
export function safeEqualBytes(a: Buffer, b: Buffer): boolean {
  if (a.length === 0 || a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/** Constant-time compare of two hex digests; safe against length leaks. */
export function safeEqualHex(expectedHex: string, gotHex: string): boolean {
  return safeEqualBytes(Buffer.from(expectedHex, "hex"), Buffer.from(gotHex, "hex"));
}
