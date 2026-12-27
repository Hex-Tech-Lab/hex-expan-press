import type { RefundPart } from "../../src/domain/payments/payments.port.ts";
import { dbFault } from "./db_fault.ts";
import { reportPaymentFault } from "./fault_reporter.ts";
import { bookMarkedRefund } from "./refund_booking.ts";
import { markSaleRefunded, type RecordedPart, readRefundParts, recordRefundPart, saleIsRefunded } from "./refund_mark.ts";
import { getSupabaseAdmin } from "./supabase_admin.ts";

/** What a verified refund returned: "full" when the ledger already checked it, or the provider's own amount. Absent when it sent none. */
export type RefundedAmount = "full" | RefundPart;

export interface RefundNotice {
  providerName: string;
  saleId: string;
  /** The provider's id of this refund. With it, refunds of one sale add up; without it, the notice is judged alone. */
  refundId?: string;
  /** The provider's id of a lost dispute. It is judged apart from the refunds: a refund notice can be about the same money. */
  disputeId?: string;
  refunded?: RefundedAmount;
}

export type RevocationResult = "revoked" | "no_active_link" | "partial_refund" | "amount_unverified" | "ambiguous_sale";

type Admin = NonNullable<Awaited<ReturnType<typeof getSupabaseAdmin>>>;
type Totals = { total_usd: number | string; presentment_currency: string | null; presentment_total: number | string | null };

/** Money compares in thousandths, the smallest unit the snapshot stores, so float noise cannot flip the result. */
const thousandths = (value: number | string): number => Math.round(Number.parseFloat(String(value)) * 1000);

/**
 * Compares the refunds of one sale, together, with what the buyer paid, tax included. Each part counts in the buyer's own currency
 * when it names it, else in US dollars, and is compared with the total in that same currency. Two currencies are never added
 * together: dollars are converted on the refund day, so there is no common rate. For the same reason a dollar amount below the total
 * cannot prove the refund was partial on a sale in another currency. A refund that names another currency shows such a sale, also
 * when the sale's own currency was not recorded. A refund whose notices disagree on the amount cannot prove a partial refund either.
 * One whose notices name different currencies proves nothing.
 * Null when that, a part in some other currency, or a part with no usable amount leaves it open.
 */
export function isFullRefund(parts: readonly RecordedPart[], totals: Totals | null): boolean | null {
  if (parts.length === 0 || !totals) return null;
  const buyer = totals.presentment_currency?.toUpperCase();
  const foreign = buyer !== undefined && buyer !== "USD";
  const paid = new Map<string, number>([["USD", thousandths(totals.total_usd)]]);
  if (foreign && totals.presentment_total !== null) paid.set(buyer, thousandths(totals.presentment_total));
  const back = new Map<string, number>();
  let certain = true;
  for (const part of parts) {
    if (part?.incomparable) {
      certain = false;
      continue;
    }
    const amounts = [part?.original, part].map((money) => ({ currency: money?.currency.toUpperCase(), value: money?.amount ?? Number.NaN }));
    const used = amounts.find((m) => m.currency === buyer && paid.has(m.currency ?? "") && Number.isFinite(m.value)) ?? amounts.find((m) => m.currency === "USD" && Number.isFinite(m.value));
    if (!used?.currency || !Number.isFinite(paid.get(used.currency))) {
      certain = false;
      continue;
    }
    const refundedElsewhere = part?.original !== undefined && part.original.currency.toUpperCase() !== "USD";
    if (part?.disputed || (used.currency === "USD" && (foreign || refundedElsewhere))) certain = false;
    back.set(used.currency, (back.get(used.currency) ?? 0) + thousandths(used.value));
  }
  // One currency covering its own total is enough. Any other part only adds to that, so it cannot undo it.
  for (const [currency, value] of back) if (value >= (paid.get(currency) ?? Number.NaN)) return true;
  return certain ? false : null;
}

async function paidTotals(sb: Admin, notice: RefundNotice, signal: AbortSignal): Promise<Totals | null> {
  const { data, error } = await sb
    .from("payment_sale_snapshots")
    .select("total_usd, presentment_currency, presentment_total")
    .eq("provider", notice.providerName)
    .eq("sale_id", notice.saleId)
    .abortSignal(signal)
    .maybeSingle();
  if (error) throw new Error(`link revocation: sale total lookup failed: ${dbFault(error)}`);
  return data as Totals | null;
}

/** download_events has no provider column, so a sale id that two providers share cannot be told apart there. */
async function soldByAnotherProvider(sb: Admin, notice: RefundNotice, signal: AbortSignal): Promise<boolean> {
  const { data, error } = await sb.from("orders").select("provider").eq("sale_id", notice.saleId).neq("provider", notice.providerName).limit(1).abortSignal(signal);
  if (error) throw new Error(`link revocation: provider check failed: ${dbFault(error)}`);
  return (data ?? []).length > 0;
}

function reportUndecided<R extends "amount_unverified" | "ambiguous_sale">(result: R, notice: RefundNotice): R {
  reportPaymentFault(new Error(`download link kept after a refund: ${result} (sale ${notice.saleId})`), {
    area: "delivery.link_revocation",
    level: "error",
    tags: { path: result, provider: notice.providerName },
  });
  return result;
}

/** Judges the refunds and marks the sale when it is fully refunded. "marked" means the mark is written, now or earlier. */
async function markIfFull(sb: Admin, notice: RefundNotice, parts: "full" | readonly RecordedPart[], signal: AbortSignal): Promise<"marked" | "partial_refund" | "amount_unverified" | "ambiguous_sale"> {
  const full = parts === "full" || isFullRefund(parts, await paidTotals(sb, notice, signal));
  const alreadyMarked = await saleIsRefunded(sb, notice.saleId, signal, notice.providerName);
  if (!alreadyMarked && full === null) return reportUndecided("amount_unverified", notice);
  if (!alreadyMarked && !full) return "partial_refund";
  // Asked for a marked sale too: "marked" ends every link of this sale id, and another provider may have sold under it since.
  if (await soldByAnotherProvider(sb, notice, signal)) return reportUndecided("ambiguous_sale", notice);
  if (!alreadyMarked) {
    await markSaleRefunded(sb, notice.providerName, notice.saleId, signal);
  } else if (!full) {
    // A mark is final. A later notice that does not show a full refund is reported, because a person may have to send the file.
    reportPaymentFault(new Error(`download link stays ended, but a later notice does not show a full refund (sale ${notice.saleId})`), {
      area: "delivery.link_revocation",
      level: "warning",
      tags: { path: "refund_mark_contradicted", provider: notice.providerName },
    });
  }
  return "marked";
}

/** What to judge: this notice alone, every notice of this dispute, or every recorded refund of the sale. The notice is recorded first. */
async function refundsSoFar(sb: Admin, notice: RefundNotice, signal: AbortSignal): Promise<"full" | readonly RecordedPart[]> {
  const { refunded, refundId, disputeId } = notice;
  if (refunded === "full") return "full";
  if (disputeId) {
    // Recorded for a sale that is stored later (applyRecordedRefunds).
    await recordRefundPart(sb, notice.providerName, notice.saleId, disputeId, typeof refunded === "object" ? refunded : null, signal, "dispute");
    // Judged by all notices of this dispute, as applyRecordedRefunds does, so the result does not depend on when the sale arrives.
    return await readRefundParts(sb, notice.providerName, notice.saleId, signal, "dispute", disputeId);
  }
  if (!refundId) return refunded ? [refunded] : [];
  // Written before the sale total is read. A sale writes its total and then reads the refunds, so whichever runs second sees both.
  await recordRefundPart(sb, notice.providerName, notice.saleId, refundId, refunded ?? null, signal);
  return await readRefundParts(sb, notice.providerName, notice.saleId, signal);
}

/**
 * Marks a fully refunded sale, so no link can be issued or used from now on, and ends its active links by setting their expiry to
 * now. Repeating it is harmless. Refunds of one sale add up; while they do not cover it, the link keeps working. A refund that cannot
 * be compared with the sale, or a sale id shared by two providers, also leaves it working and is reported, because a person must decide.
 * A sale marked here also gets its refund row in the ledger, if the provider's own refund event has not booked it already.
 * Throws on any database fault, so the webhook answers 503 and the provider sends the notice again.
 */
export async function revokeDownloadLinks(notice: RefundNotice, signal: AbortSignal = new AbortController().signal): Promise<RevocationResult> {
  const sb = await getSupabaseAdmin();
  if (!sb) throw new Error("link revocation: service-role client unavailable");
  // The mark goes first. Delivery inserts its link and then looks for the mark, so whichever runs second sees the other's row,
  // and the download route checks the mark again when a link is used.
  const outcome = await markIfFull(sb, notice, await refundsSoFar(sb, notice, signal), signal);
  if (outcome !== "marked") return outcome;
  const now = new Date().toISOString();
  const { data, error } = await sb
    .from("download_events")
    .update({ expires_at: now })
    .eq("sale_id", notice.saleId)
    .eq("event_type", "link_issued")
    .gt("expires_at", now)
    .select("id")
    .abortSignal(signal);
  if (error) throw new Error(`link revocation: update failed: ${dbFault(error)}`);
  // Last, so that a fault in the ledger never keeps a link alive. A repeated notice books what an earlier one could not.
  await bookMarkedRefund(sb, notice.providerName, notice.saleId, signal);
  return (data ?? []).length > 0 ? "revoked" : "no_active_link";
}

/**
 * Applies refunds that arrived before their sale was recorded. Called once the sale and its total are stored and before delivery,
 * so a sale already refunded in full gets the mark and its refund row, and no link goes out. Throws on a database fault, so the provider retries the sale.
 */
export async function applyRecordedRefunds(providerName: string, saleId: string, signal: AbortSignal = new AbortController().signal): Promise<void> {
  const sb = await getSupabaseAdmin();
  if (!sb) return; // The snapshot write just before this already refused a money-path runtime without a database.
  const parts = await readRefundParts(sb, providerName, saleId, signal);
  if (parts.length > 0) await markIfFull(sb, { providerName, saleId }, parts, signal);
  for (const dispute of await readRefundParts(sb, providerName, saleId, signal, "dispute")) await markIfFull(sb, { providerName, saleId }, [dispute], signal);
  // Also without parts: a notice whose amount was already checked leaves only the mark.
  await bookMarkedRefund(sb, providerName, saleId, signal);
}
