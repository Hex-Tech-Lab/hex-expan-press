import { reportPaymentFault } from "./fault_reporter.ts";
import { markSaleRefunded } from "./refund_mark.ts";
import { getSupabaseAdmin } from "./supabase_admin.ts";

/** What a verified refund returned: "full" when the ledger already checked it, or the provider's own amount. Absent when it sent none. */
export type RefundedAmount = "full" | { amount: number; currency: string };

export interface RefundNotice {
  providerName: string;
  saleId: string;
  refunded?: RefundedAmount;
}

export type RevocationResult = "revoked" | "no_active_link" | "partial_refund" | "amount_unverified" | "ambiguous_sale";

type Admin = NonNullable<Awaited<ReturnType<typeof getSupabaseAdmin>>>;
type Totals = { total_usd: number | string; presentment_currency: string | null; presentment_total: number | string | null };

/** Money compares in thousandths, the smallest unit the snapshot stores, so float noise cannot flip the result. */
const thousandths = (value: number | string): number => Math.round(Number.parseFloat(String(value)) * 1000);

/** Compares a refund with what the buyer paid, tax included, in the currency of the refund. Null when there is nothing to compare with. */
export function isFullRefund(refunded: RefundedAmount | undefined, totals: Totals | null): boolean | null {
  if (refunded === "full") return true;
  if (!refunded || !totals || !Number.isFinite(refunded.amount)) return null;
  const currency = refunded.currency.toUpperCase();
  const paid =
    currency === "USD" ? totals.total_usd : currency === totals.presentment_currency?.toUpperCase() ? totals.presentment_total : null;
  if (paid === null) return null;
  const [back, total] = [thousandths(refunded.amount), thousandths(paid)];
  return Number.isFinite(total) ? back >= total : null;
}

async function paidTotals(sb: Admin, notice: RefundNotice, signal: AbortSignal): Promise<Totals | null> {
  const { data, error } = await sb
    .from("payment_sale_snapshots")
    .select("total_usd, presentment_currency, presentment_total")
    .eq("provider", notice.providerName)
    .eq("sale_id", notice.saleId)
    .abortSignal(signal)
    .maybeSingle();
  if (error) throw new Error(`link revocation: sale total lookup failed: ${error.message}`);
  return data as Totals | null;
}

/** download_events has no provider column, so a sale id that two providers share cannot be told apart there. */
async function soldByAnotherProvider(sb: Admin, notice: RefundNotice, signal: AbortSignal): Promise<boolean> {
  const { data, error } = await sb.from("orders").select("provider").eq("sale_id", notice.saleId).neq("provider", notice.providerName).limit(1).abortSignal(signal);
  if (error) throw new Error(`link revocation: provider check failed: ${error.message}`);
  return (data ?? []).length > 0;
}

/**
 * Marks a fully refunded sale, so no link can be issued or used from now on, and ends its active links by setting their expiry to now. Repeating it is harmless. A partial refund leaves the link working. A refund that cannot be compared with the sale,
 * or a sale id shared by two providers, also leaves it working and is reported, because a person must decide.
 * Throws on any database fault, so the webhook answers 503 and the provider sends the notice again.
 */
export async function revokeDownloadLinks(notice: RefundNotice, signal: AbortSignal = new AbortController().signal): Promise<RevocationResult> {
  const sb = await getSupabaseAdmin();
  if (!sb) throw new Error("link revocation: service-role client unavailable");
  const undecided = (result: "amount_unverified" | "ambiguous_sale"): RevocationResult => {
    reportPaymentFault(new Error(`download link kept after a refund: ${result} (sale ${notice.saleId})`), {
      area: "delivery.link_revocation",
      level: "error",
      tags: { path: result, provider: notice.providerName },
    });
    return result;
  };
  const full = isFullRefund(notice.refunded, notice.refunded === "full" ? null : await paidTotals(sb, notice, signal));
  if (full === null) return undecided("amount_unverified");
  if (!full) return "partial_refund";
  if (await soldByAnotherProvider(sb, notice, signal)) return undecided("ambiguous_sale");
  // The mark goes first. Delivery inserts its link and then looks for the mark, so whichever runs second sees the other's row,
  // and the download route checks the mark again when a link is used.
  await markSaleRefunded(sb, notice.providerName, notice.saleId, signal);
  const now = new Date().toISOString();
  const { data, error } = await sb
    .from("download_events")
    .update({ expires_at: now })
    .eq("sale_id", notice.saleId)
    .eq("event_type", "link_issued")
    .gt("expires_at", now)
    .select("id")
    .abortSignal(signal);
  if (error) throw new Error(`link revocation: update failed: ${error.message}`);
  return (data ?? []).length > 0 ? "revoked" : "no_active_link";
}
