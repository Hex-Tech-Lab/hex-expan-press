/**
 * Buyer retention purge (ADR-0092 decision 2): deletes the expired contact and clears the sale's links to the buyer:
 * orders.email_hash, and the click id in orders.attribution_id.
 * The sale itself stays.
 * Window comes from GLOBAL.retention.buyer_contact_days. Store failures throw RetentionStoreError loudly.
 */
import { getSupabaseAdmin } from "./supabase_admin.ts";
import { GLOBAL } from "./settings_registry.ts";

const DAY_MS = 86_400_000;

/** The retention store could not be used. Callers answer 500 so the scheduler retries, and report it. */
export class RetentionStoreError extends Error {
  readonly code?: string;

  constructor(message: string, options?: { cause?: unknown; code?: string }) {
    super(message, options);
    this.name = "RetentionStoreError";
    this.code = options?.code;
  }
}

/** The ISO instant `days` before `now` using exact 24-hour days. */
export function retentionCutoffIso(now: Date, days: number): string {
  return new Date(now.getTime() - days * DAY_MS).toISOString();
}

/** Runs the purge function. A thrown client or transport failure is replaced by its error name, never its raw text. */
async function callPurge(now: Date) {
  try {
    const supabase = await getSupabaseAdmin();
    if (!supabase) throw new RetentionStoreError("retention: Supabase service client is not configured");
    // Bounded, because the refund check of the daily job waits for it.
    return await supabase
      .rpc("purge_expired_sale_contacts", { p_retention_days: GLOBAL.retention.buyer_contact_days, p_now: now.toISOString() })
      .abortSignal(AbortSignal.timeout(GLOBAL.payments.sync_http_timeout_ms));
  } catch (err) {
    if (err instanceof RetentionStoreError) throw err;
    throw new RetentionStoreError(`retention: purge_expired_sale_contacts threw (${err instanceof Error ? err.name : "unknown"})`);
  }
}

/**
 * Deletes expired buyer contacts, and clears the links of those sales, in one set-based SQL function (public.purge_expired_sale_contacts).
 * The count is that of the contacts.
 * Never logs or includes buyer email addresses in thrown errors.
 */
export async function purgeExpiredBuyerData(now: Date = new Date()): Promise<{ contacts_deleted: number }> {
  const { data, error } = await callPurge(now);
  if (error) {
    // Emit only the error code, never raw store messages that could echo a row value.
    const code = "code" in error && typeof error.code === "string" && error.code ? error.code : undefined;
    throw new RetentionStoreError(
      `retention: purge_expired_sale_contacts failed${code ? ` (${code})` : ""}`,
      code ? { code } : undefined,
    );
  }
  if (typeof data !== "number" || !Number.isInteger(data) || data < 0) {
    throw new RetentionStoreError("retention: purge_expired_sale_contacts returned an invalid count");
  }
  return { contacts_deleted: data };
}
