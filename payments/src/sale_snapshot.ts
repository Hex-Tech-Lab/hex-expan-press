import { z } from "zod";
import { reportPaymentFault } from "./fault_reporter.ts";
import { isMoneyPath } from "./settings_registry.ts";
import { getSupabaseAdmin } from "./supabase_admin.ts";
import { bounded } from "./webhook_budget.ts";
import { NUMERIC_12_2_MAX, NUMERIC_14_4_MAX, NUMERIC_15_3_MAX } from "./provider.ts";

export type SaleSnapshotInput = Readonly<Record<string, string | number | boolean | null>>;

export interface PaymentSaleSnapshotRow {
  provider: string;
  sale_id: string;
  occurred_at: string;
  time_precision: "milliseconds" | "seconds";
  settlement_currency: "USD";
  subtotal_usd: number;
  tax_usd: number;
  total_usd: number;
  usd_total: number | null;
  tax_rate_pct: number;
  tax_behavior: string | null;
  presentment_currency: string | null;
  presentment_subtotal: number | null;
  presentment_tax: number | null;
  presentment_total: number | null;
  fx_rate_presentment_per_usd: number | null;
  fx_rate_source: string | null;
  quote_id: string | null;
  billing_country: string | null;
  snapshot: Record<string, string | number | boolean | null>;
}

/** Settlement is USD, whose minor unit is the cent. */
const USD_MINOR_UNITS = 2;
/** Scale of the presentment columns (numeric(15,3)). */
const PRESENTMENT_COLUMN_SCALE = 3;
const USD_AMOUNT_FIELDS = ["subtotal_usd", "tax_usd", "total_usd", "usd_total"] as const;
const PRESENTMENT_AMOUNT_FIELDS = ["presentment_subtotal", "presentment_tax", "presentment_total"] as const;

/**
 * Decimal places of a number as JavaScript writes it (the shortest text that reads back as the same value), so 19.99 has 2 and
 * 0.1 + 0.2 has 17. Exponent forms are counted too: 1e-7 has 7.
 */
export function decimalPlaces(value: number): number {
  const [mantissa, exponent] = String(Math.abs(value)).split("e");
  const fraction = mantissa?.split(".")[1] ?? "";
  return Math.max(0, fraction.length - Number(exponent ?? 0));
}

// Intl.NumberFormat formats any well-formed three-letter code (XYZ resolves to 2 digits), so only codes the runtime lists as
// currencies count. The list leaves out the X-codes for no currency, metals and testing (XXX, XAU, XTS), which a sale never uses.
const ISO_CURRENCIES = new Set(Intl.supportedValuesOf("currency"));

/** ISO 4217 minor units for a currency code (USD 2, JPY 0, KWD 3), or undefined when the code is not a currency code. */
export function currencyMinorUnits(code: string): number | undefined {
  if (!ISO_CURRENCIES.has(code)) return undefined;
  try {
    return new Intl.NumberFormat("en", { style: "currency", currency: code }).resolvedOptions().maximumFractionDigits;
  } catch {
    return undefined;
  }
}

const SaleSnapshotRowSchema = z.strictObject({
  provider: z.string().min(1),
  sale_id: z.string().min(1),
  occurred_at: z.string().refine((v) => !Number.isNaN(Date.parse(v)), {
    message: "occurred_at must be a parseable timestamp",
  }),
  time_precision: z.enum(["milliseconds", "seconds"]),
  settlement_currency: z.literal("USD"),
  // The bounds mirror the column precisions in 20261203153130_payment_sale_snapshots.sql, so a value the table would refuse is
  // refused here, before any order is written. numeric(12,2) holds up to 9999999999.99; numeric(14,2) up to 999999999999.99;
  // numeric(14,4) up to 9999999999.9999.
  subtotal_usd: z.number().finite().min(0).max(NUMERIC_12_2_MAX),
  tax_usd: z.number().finite().min(0).max(NUMERIC_12_2_MAX),
  total_usd: z.number().finite().min(0).max(NUMERIC_12_2_MAX),
  // Negative totals are refused: a refund or credit has its own path and never arrives as a negative sale (decision 13 Dec 2026).
  usd_total: z.number().finite().min(0).max(NUMERIC_12_2_MAX).nullable(),
  tax_rate_pct: z.number().finite().min(0).max(100),
  tax_behavior: z.string().nullable(),
  presentment_currency: z.string().nullable(),
  presentment_subtotal: z.number().finite().min(0).max(NUMERIC_15_3_MAX).nullable(),
  presentment_tax: z.number().finite().min(0).max(NUMERIC_15_3_MAX).nullable(),
  presentment_total: z.number().finite().min(0).max(NUMERIC_15_3_MAX).nullable(),
  // The column is numeric(14,4): a positive rate below 0.0001 rounds to zero and violates the table check, so the floor is 0.0001.
  fx_rate_presentment_per_usd: z.number().finite().min(0.0001).max(NUMERIC_14_4_MAX).nullable(),
  fx_rate_source: z.string().nullable(),
  quote_id: z.string().nullable(),
  billing_country: z.string().regex(/^[A-Z]{2}$/).nullable(),
  snapshot: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()])),
}).superRefine((row, ctx) => {
  // An amount with more decimals than its currency's minor unit is refused, never rounded: Postgres would round it silently to
  // the column scale, and the stored sale would differ from what the provider charged (decision 13 Dec 2026, cubic P2 on PR 170).
  for (const field of USD_AMOUNT_FIELDS) {
    const value = row[field];
    if (value !== null && decimalPlaces(value) > USD_MINOR_UNITS) {
      ctx.addIssue({ code: "custom", path: [field], message: `${field} has more decimals than the USD minor unit (${USD_MINOR_UNITS})` });
    }
  }
  const minor = row.presentment_currency === null ? undefined : currencyMinorUnits(row.presentment_currency);
  if (row.presentment_currency !== null && minor === undefined) {
    ctx.addIssue({ code: "custom", path: ["presentment_currency"], message: "presentment_currency is not an ISO 4217 code" });
  }
  // With no known currency the column scale is the only limit; a currency whose minor unit is above it (CLF, UYW) is refused.
  const allowed = Math.min(minor ?? PRESENTMENT_COLUMN_SCALE, PRESENTMENT_COLUMN_SCALE);
  for (const field of PRESENTMENT_AMOUNT_FIELDS) {
    const value = row[field];
    if (value !== null && decimalPlaces(value) > allowed) {
      ctx.addIssue({
        code: "custom",
        path: [field],
        message: `${field} has more decimals than ${row.presentment_currency ?? "the column"} allows (${allowed})`,
      });
    }
  }
});

const orNull = <T>(val: T | undefined): T | null => (val === undefined ? null : val);

/** The presentment fields that describe what the buyer saw in their own currency. They are a record only: the sale books in USD.
 *  quote_id names the FX quote behind the rate, so it goes with the rate (cubic P2, PR 216). */
const PRESENTMENT_RECORD_FIELDS = [
  "presentment_currency",
  ...PRESENTMENT_AMOUNT_FIELDS,
  "fx_rate_presentment_per_usd",
  "fx_rate_low",
  "fx_rate_high",
  "fx_rate_exact",
  "quote_id",
] as const;

export type UnusablePresentment =
  | "presentment_currency_not_iso"
  | "presentment_amount_out_of_range"
  | "presentment_amount_precision"
  | "presentment_fx_rate_out_of_range";

/** True for a value that is set. A snapshot key can be absent at run time, though its type says it is always there. */
function isSet(value: unknown): boolean {
  return value !== null && value !== undefined;
}

/** True when the value fits a presentment amount column: null, or a finite number in [0, numeric(15,3) max]. */
function amountInRange(value: unknown): boolean {
  return !isSet(value) || (typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= NUMERIC_15_3_MAX);
}

/**
 * Why the presentment figures of a snapshot cannot be stored, or null when they can. These are every rule the row check below applies
 * to the presentment fields: a currency that is not an ISO 4217 code (a value that is not a string included), an amount that is not
 * a finite number in the column's range, an amount with more decimals than that currency (or, with no currency, the column) allows,
 * and a stored rate outside numeric(14,4). A test pins that the two agree.
 */
export function unusablePresentment(saleSnapshot: SaleSnapshotInput): UnusablePresentment | null {
  const currency = saleSnapshot.presentment_currency;
  if (isSet(currency) && typeof currency !== "string") return "presentment_currency_not_iso";
  const minor = typeof currency === "string" ? currencyMinorUnits(currency) : undefined;
  if (typeof currency === "string" && minor === undefined) return "presentment_currency_not_iso";
  const { presentment_subtotal, presentment_tax, presentment_total, fx_rate_presentment_per_usd: rate } = saleSnapshot;
  const amounts = [presentment_subtotal, presentment_tax, presentment_total];
  if (!amounts.every(amountInRange)) return "presentment_amount_out_of_range";
  const allowed = Math.min(minor ?? PRESENTMENT_COLUMN_SCALE, PRESENTMENT_COLUMN_SCALE);
  for (const value of amounts) {
    if (typeof value === "number" && decimalPlaces(value) > allowed) return "presentment_amount_precision";
  }
  const rateStorable = typeof rate === "number" && Number.isFinite(rate) && rate >= 0.0001 && rate <= NUMERIC_14_4_MAX;
  if (isSet(rate) && !rateStorable) {
    return "presentment_fx_rate_out_of_range";
  }
  return null;
}

/**
 * The snapshot with its presentment figures set to not recorded, and fx_rate_source saying why. A paid sale is booked and
 * delivered on its USD figures; a presentment record the table would refuse must not stop that (ultrareview finding 2, PR 206).
 * The USD figures are left exactly as they came, so a USD fault still refuses the sale.
 */
export function withoutPresentment(saleSnapshot: SaleSnapshotInput, reason: string): SaleSnapshotInput {
  const cleared = Object.fromEntries(PRESENTMENT_RECORD_FIELDS.filter((field) => Object.hasOwn(saleSnapshot, field)).map((field) => [field, null]));
  return { ...saleSnapshot, ...cleared, fx_rate_source: `not recorded: ${reason}` };
}

/**
 * Maps a SaleCompletedEvent.saleSnapshot and event identity into the exact column shape of
 * public.payment_sale_snapshots (migration 20261203153130_payment_sale_snapshots.sql).
 */
export function buildSaleSnapshotRow(
  provider: string,
  saleId: string,
  saleSnapshot: SaleSnapshotInput,
): PaymentSaleSnapshotRow {
  if (typeof saleSnapshot !== "object" || saleSnapshot === null || Array.isArray(saleSnapshot)) {
    throw new TypeError("sale_snapshot: saleSnapshot must be a non-null plain object");
  }
  const candidate = {
    provider,
    sale_id: saleId,
    occurred_at: saleSnapshot.occurred_at,
    time_precision: saleSnapshot.time_precision,
    settlement_currency: saleSnapshot.settlement_currency,
    subtotal_usd: saleSnapshot.subtotal_usd,
    tax_usd: saleSnapshot.tax_usd,
    total_usd: saleSnapshot.total_usd,
    usd_total: orNull(saleSnapshot.usd_total),
    tax_rate_pct: saleSnapshot.tax_rate_pct,
    tax_behavior: orNull(saleSnapshot.tax_behavior),
    presentment_currency: orNull(saleSnapshot.presentment_currency),
    presentment_subtotal: orNull(saleSnapshot.presentment_subtotal),
    presentment_tax: orNull(saleSnapshot.presentment_tax),
    presentment_total: orNull(saleSnapshot.presentment_total),
    fx_rate_presentment_per_usd: orNull(saleSnapshot.fx_rate_presentment_per_usd),
    fx_rate_source: orNull(saleSnapshot.fx_rate_source),
    quote_id: orNull(saleSnapshot.quote_id),
    billing_country: orNull(saleSnapshot.billing_country),
    snapshot: { ...saleSnapshot },
  };
  const parsed = SaleSnapshotRowSchema.safeParse(candidate);
  if (!parsed.success) {
    const details = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
    throw new Error(`sale_snapshot: row validation failed: ${details}`);
  }
  return parsed.data;
}

type SnapshotClient = Awaited<ReturnType<typeof getSupabaseAdmin>>;

/**
 * The admin client for payment_sale_snapshots, for one named action. Returns null only outside a money-path runtime with no
 * database. In a money-path runtime with no database it throws, naming the action it refuses. A client-creation failure is
 * logged and rethrown. This is the one place the money-path rule is applied to the snapshot table.
 */
async function snapshotClient(action: "write" | "confirm"): Promise<SnapshotClient> {
  let supabase: SnapshotClient;
  try {
    supabase = await getSupabaseAdmin();
  } catch (err) {
    reportPaymentFault(err, { area: "sale_snapshot.client", extra: { action } });
    throw err instanceof Error ? err : new Error(String(err));
  }
  if (!supabase && isMoneyPath()) {
    const refusal =
      action === "write" ? "refusing to drop sale snapshot" : "refusing to acknowledge a contended sale without its snapshot";
    const err = new Error(`sale_snapshot: SUPABASE_URL/SUPABASE_SECRET_KEY missing in a money-path runtime — ${refusal}`);
    reportPaymentFault(err, { area: "sale_snapshot.client", extra: { action } });
    throw err;
  }
  return supabase;
}

/**
 * Inserts one row into public.payment_sale_snapshots on (provider, sale_id). An existing row is left unchanged
 * (ignoreDuplicates), so the first write wins. On any write failure it reports through reportPaymentFault (console and
 * Sentry) and rethrows, so the webhook returns an error and the provider retries. In a non-money runtime with no database it logs and returns
 * without writing; the money path throws instead.
 */
export async function recordSaleSnapshot(
  provider: string,
  saleId: string,
  saleSnapshot: SaleSnapshotInput,
): Promise<void> {
  let row: PaymentSaleSnapshotRow;
  try {
    row = buildSaleSnapshotRow(provider, saleId, saleSnapshot);
  } catch (err) {
    reportPaymentFault(err, { area: "sale_snapshot.build_row", extra: { provider, saleId } });
    throw err instanceof Error ? err : new Error(String(err));
  }

  const supabase = await snapshotClient("write");
  if (!supabase) {
    // Non-money runtime with no database: nothing is written, and that is logged rather than silent.
    reportPaymentFault("Supabase not configured in this runtime; snapshot not written", {
      area: "sale_snapshot.write",
      level: "warning",
      extra: { provider, saleId },
    });
    return;
  }

  try {
    const { error } = await supabase
      .from("payment_sale_snapshots")
      // First write wins: a snapshot is a point-in-time record. A retry must not overwrite an exact rate with a later
      // interval, or change the figures of a sale that is already recorded.
      .upsert(row, { onConflict: "provider,sale_id", ignoreDuplicates: true });
    if (error) {
      throw Object.assign(
        new Error(`sale_snapshot: Supabase payment_sale_snapshots upsert failed: ${error.message}`),
        { code: (error as { code?: string }).code },
      );
    }
  } catch (err) {
    reportPaymentFault(err, { area: "sale_snapshot.write", extra: { provider, saleId } });
    throw err instanceof Error ? err : new Error(String(err));
  }
}

/**
 * Reports whether public.payment_sale_snapshots already holds the row for (provider, sale_id). The webhook lock uses this
 * before it acknowledges a contended sale: a sale whose snapshot write failed must not be acknowledged, or the provider
 * stops retrying and the snapshot is lost. A read failure throws (the webhook answers 500 and the provider retries).
 * With no database in a non-money runtime, nothing is written by design, so this reports true, and the reason is logged.
 */
export async function saleSnapshotRecorded(provider: string, saleId: string, signal?: AbortSignal): Promise<boolean> {
  const supabase = await snapshotClient("confirm");
  if (!supabase) {
    reportPaymentFault("Supabase not configured in this runtime; snapshot confirm reports recorded", {
      area: "sale_snapshot.confirm",
      level: "warning",
      extra: { provider, saleId },
    });
    return true;
  }
  try {
    // The read takes the request signal like every other Supabase read on the webhook path, so a stalled confirm is cut at
    // the deadline instead of holding the response (the same budget rule as findSaleAsync and saleDeliveryConfirmed).
    const query = supabase
      .from("payment_sale_snapshots")
      .select("sale_id")
      .eq("provider", provider)
      .eq("sale_id", saleId);
    const { data, error } = await bounded(query, signal).maybeSingle();
    if (error) {
      throw Object.assign(
        new Error(`sale_snapshot: Supabase payment_sale_snapshots confirm failed: ${error.message}`),
        { code: (error as { code?: string }).code },
      );
    }
    return data !== null;
  } catch (err) {
    reportPaymentFault(err, { area: "sale_snapshot.confirm", extra: { provider, saleId } });
    throw err instanceof Error ? err : new Error(String(err));
  }
}
