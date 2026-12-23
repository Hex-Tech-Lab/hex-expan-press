import { findSaleAsync } from "./ledger.ts";
import { getSupabaseAdmin } from "./supabase_admin.ts";
import { usdToCents } from "./split.ts";

/** A verified refund notice, as far as the download link is concerned. */
export interface RefundNotice {
  providerName: string;
  saleId: string;
  /** Refunded amount in USD cents, tax included. Absent when the provider does not report one. */
  refundedCents?: number;
}

export type RevocationResult = "revoked" | "no_active_link" | "partial_refund";

/**
 * Ends every active download link of a fully refunded sale by setting its expiry to now, which the download route already
 * enforces. Repeating it is harmless. A refund below the recorded sale amount is partial and leaves the link working.
 * Throws on any database fault, so the webhook answers 503 and the provider sends the notice again.
 */
export async function revokeDownloadLinks(notice: RefundNotice, signal?: AbortSignal): Promise<RevocationResult> {
  const sale = await findSaleAsync(notice.providerName, notice.saleId, undefined, signal);
  if (sale && notice.refundedCents !== undefined && notice.refundedCents < usdToCents(sale.amount_usd)) return "partial_refund";
  const sb = await getSupabaseAdmin();
  if (!sb) throw new Error("link revocation: service-role client unavailable");
  const now = new Date().toISOString();
  let query = sb
    .from("download_events")
    .update({ expires_at: now })
    .eq("sale_id", notice.saleId)
    .eq("event_type", "link_issued")
    .gt("expires_at", now);
  if (signal) query = query.abortSignal(signal);
  const { data, error } = await query.select("id");
  if (error) throw new Error(`link revocation: update failed: ${error.message}`);
  return (data ?? []).length > 0 ? "revoked" : "no_active_link";
}
