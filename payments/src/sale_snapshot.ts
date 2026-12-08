import { z } from "zod";
import { reportPaymentFault } from "./fault_reporter.ts";
import { isMoneyPath } from "./settings_registry.ts";
import { getSupabaseAdmin } from "./supabase_admin.ts";
import { bounded } from "./webhook_budget.ts";
import { NUMERIC_12_2_MAX, NUMERIC_14_2_MAX, NUMERIC_14_4_MAX } from "./provider.ts";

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
  usd_total: z.number().finite().min(-NUMERIC_12_2_MAX).max(NUMERIC_12_2_MAX).nullable(),
  tax_rate_pct: z.number().finite().min(0).max(100),
  tax_behavior: z.string().nullable(),
  presentment_currency: z.string().nullable(),
  presentment_subtotal: z.number().finite().min(0).max(NUMERIC_14_2_MAX).nullable(),
  presentment_tax: z.number().finite().min(0).max(NUMERIC_14_2_MAX).nullable(),
  presentment_total: z.number().finite().min(0).max(NUMERIC_14_2_MAX).nullable(),
  // The column is numeric(14,4): a positive rate below 0.0001 rounds to zero and violates the table check, so the floor is 0.0001.
  fx_rate_presentment_per_usd: z.number().finite().min(0.0001).max(NUMERIC_14_4_MAX).nullable(),
  fx_rate_source: z.string().nullable(),
  quote_id: z.string().nullable(),
  billing_country: z.string().regex(/^[A-Z]{2}$/).nullable(),
  snapshot: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()])),
});

const orNull = <T>(val: T | undefined): T | null => (val === undefined ? null : val);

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
