/**
 * B2C buyer consent receipts (GDPR Article 7(1): the controller must be able to demonstrate consent).
 *
 * The route writes these rows server-side BEFORE it returns any payment-provider redirect or overlay payload. Two consents,
 * never one bundled checkbox:
 *   - buyer_notice_acceptance: required, gates checkout. The purchase notice (terms, and that the download link is sent to the
 *     buyer's email for this purchase). It is NOT marketing.
 *   - marketing_optin: optional, default unchecked. A row exists only when the buyer ticks it. The download never depends on it.
 *
 * Text versions and purposes are passed in from the settings registry (payments/src/settings_registry.ts), never hard-coded here.
 * Times are stored as UTC milliseconds; display converts to Cairo time.
 */
import { z } from "zod";
import type { getSupabaseAdmin } from "../../../payments/src/supabase_admin";

type SupabaseAdmin = NonNullable<Awaited<ReturnType<typeof getSupabaseAdmin>>>;

export const NOTICE_CONSENT_KIND = "buyer_notice_acceptance";
export const MARKETING_CONSENT_KIND = "marketing_optin";
export type BuyerConsentKind = typeof NOTICE_CONSENT_KIND | typeof MARKETING_CONSENT_KIND;

export const CONSENT_RECEIPT_TABLE = "buyer_consent_receipts";

/** One row to insert. `granted` is always true: a refusal writes no row. */
export interface ConsentReceiptRow {
  sale_intent_id: string;
  product_id: string;
  provider: string;
  consent_kind: BuyerConsentKind;
  granted: true;
  consent_text_version: string;
  purposes: string[];
  recorded_at_ms: number;
}

/** Validates every row before it reaches the database. A consent record is evidence, so a malformed row is refused, never stored. */
export const ConsentReceiptRowsSchema = z
  .array(
    z.object({
      // Non-blank after trimming, matching the table's btrim check on provider (min(1) let a whitespace-only value through).
      sale_intent_id: z.string().regex(/\S/),
      product_id: z.string().regex(/\S/),
      provider: z.string().regex(/\S/),
      consent_kind: z.enum([NOTICE_CONSENT_KIND, MARKETING_CONSENT_KIND] as const),
      granted: z.literal(true),
      // Matches the table checks: consent_text_version is non-blank, purposes is non-empty, recorded_at_ms is positive.
      consent_text_version: z.string().regex(/\S/, { message: "Invalid input" }),
      purposes: z.array(z.string().min(1)).min(1),
      recorded_at_ms: z.number().int().positive(),
    }),
  )
  .min(1);

/** A row as the database returned it (only the columns the route needs). */
export interface PersistedConsentReceipt {
  id: string;
  consent_kind: string;
}

export interface BuildConsentReceiptsInput {
  saleIntentId: string;
  productId: string;
  provider: string;
  /** Moment of consent, UTC epoch milliseconds. */
  recordedAtMs: number;
  notice: { textVersion: string; purpose: string };
  marketing: { textVersion: string; purpose: string; optedIn: boolean };
}

/** Thrown when the receipt insert fails or returns an unexpected row count. The route refuses the checkout on it. */
export class ConsentReceiptWriteError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "ConsentReceiptWriteError";
  }
}

/**
 * Thrown when a row fails the schema check before any database call. Deterministic: the same input fails again, so it is a
 * refusal of the request (400), never a retryable 503. Extends ConsentReceiptWriteError so callers that catch the write
 * family still see it; the route tests this class first.
 */
export class ConsentReceiptValidationError extends ConsentReceiptWriteError {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "ConsentReceiptValidationError";
  }
}

/** Thrown when the insert stored no purchase-notice receipt. Distinct from a write failure, because a Whop sale is refused on it. */
export class ConsentReceiptNoticeMissingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConsentReceiptNoticeMissingError";
  }
}

/**
 * Builds the receipt rows for one checkout attempt. The notice row is always present. The marketing row is present only when
 * the buyer opted in, so an unchecked box writes no marketing row at all.
 */
export function buildBuyerConsentReceipts(input: BuildConsentReceiptsInput): ConsentReceiptRow[] {
  const base = {
    sale_intent_id: input.saleIntentId,
    product_id: input.productId,
    provider: input.provider,
    granted: true as const,
    recorded_at_ms: input.recordedAtMs,
  };
  const rows: ConsentReceiptRow[] = [
    {
      ...base,
      consent_kind: NOTICE_CONSENT_KIND,
      consent_text_version: input.notice.textVersion,
      purposes: [input.notice.purpose],
    },
  ];
  if (input.marketing.optedIn) {
    rows.push({
      ...base,
      consent_kind: MARKETING_CONSENT_KIND,
      consent_text_version: input.marketing.textVersion,
      purposes: [input.marketing.purpose],
    });
  }
  return rows;
}

/**
 * Inserts the rows in one statement and returns what the database stored. Throws ConsentReceiptWriteError on a database error
 * or when the number of stored rows differs from the number sent. Nothing is swallowed: the caller refuses the checkout.
 */
export async function persistBuyerConsentReceipts(
  supabase: SupabaseAdmin,
  rows: ConsentReceiptRow[],
): Promise<PersistedConsentReceipt[]> {
  const checked = ConsentReceiptRowsSchema.safeParse(rows);
  if (!checked.success) {
    throw new ConsentReceiptValidationError(`buyer consent receipt rows failed validation: ${checked.error.message}`, {
      cause: checked.error,
    });
  }
  let result: { data: unknown; error: { message: string } | null };
  try {
    result = await supabase.from(CONSENT_RECEIPT_TABLE).insert(checked.data).select("id, consent_kind");
  } catch (err) {
    throw new ConsentReceiptWriteError("buyer consent receipt insert threw", { cause: err });
  }
  if (result.error) {
    throw new ConsentReceiptWriteError(`buyer consent receipt insert failed: ${result.error.message}`);
  }
  const stored = Array.isArray(result.data) ? (result.data as PersistedConsentReceipt[]) : [];
  if (stored.length !== rows.length) {
    throw new ConsentReceiptWriteError(`buyer consent receipt insert stored ${stored.length} of ${rows.length} rows`);
  }
  // The notice receipt is the buyer's consent on record. Without it, nothing may be sent to a provider.
  if (!stored.some((row) => row.consent_kind === NOTICE_CONSENT_KIND)) {
    throw new ConsentReceiptNoticeMissingError("buyer consent receipt insert stored no purchase-notice row");
  }
  return stored;
}

