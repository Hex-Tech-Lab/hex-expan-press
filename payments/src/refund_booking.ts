import type { SupabaseClient } from "@supabase/supabase-js";
import { reportPaymentFault } from "./fault_reporter.ts";
import { appendRefund, findRefundAsync, findSaleAsync, mirrorToLocalLedger } from "./ledger.ts";
import { listRefundMarks, refundedInFullAt } from "./refund_mark.ts";
import { getSupabaseAdmin } from "./supabase_admin.ts";

/** The lowest fence: a refund that a provider's notice books at the same time keeps its own data. */
export const LOWEST_FENCE = 0;

export type BookingResult = "booked" | "already_booked" | "not_marked" | "no_sale";

/**
 * Books the full reversal of a sale that carries the mark SALE_REFUNDED, dated when the mark was written, so that the sale no longer
 * counts as income. Repeating it is harmless: a sale has one refund row. A sale that is not recorded yet is left alone; the sale calls
 * this again once it is stored. Throws on a database fault, so the webhook answers 503 and the provider sends the notice again.
 */
export async function bookMarkedRefund(sb: SupabaseClient, provider: string, saleId: string, signal: AbortSignal): Promise<BookingResult> {
  const at = await refundedInFullAt(sb, provider, saleId, signal);
  if (!at) return "not_marked";
  const isBooked = async (): Promise<boolean> => {
    const row = await findRefundAsync(provider, saleId, undefined, signal);
    // The database can hold the row while the local file missed it. This writes nothing when the file has it.
    if (row) await mirrorToLocalLedger(row);
    return row !== null;
  };
  if (await isBooked()) return "already_booked";
  if (!(await findSaleAsync(provider, saleId, undefined, signal))) return "no_sale";
  try {
    // The write takes no signal: a write that is cut off leaves it open whether the row was saved.
    await appendRefund({ provider, sale_id: saleId, ts: at }, undefined, LOWEST_FENCE);
  } catch (err) {
    console.error(`[refund-booking] write for ${provider} sale ${saleId} failed:`, err instanceof Error ? err.message : String(err));
    // Another notice can have booked it in between, or the answer to our own write was lost. The row decides.
    if (await isBooked()) return "already_booked";
    throw err;
  }
  return "booked";
}

/**
 * The daily check: every sale marked as refunded in full must have its refund row. A missing one is booked now and reported, because
 * the webhook should have done it. One sale that fails does not stop the others. Throws when the marks cannot be read, or at the end
 * when a sale failed, so the scheduler tries again.
 */
export async function bookMissedRefunds(signal: AbortSignal = new AbortController().signal): Promise<{ marks_checked: number; refunds_booked: number }> {
  const sb = await getSupabaseAdmin();
  if (!sb) throw new Error("refund check: service-role client unavailable");
  let checked = 0;
  const booked: string[] = [];
  const failed: string[] = [];
  let firstFault: Error | undefined;
  try {
    for await (const { provider, saleId } of listRefundMarks(sb, signal)) {
      checked += 1;
      try {
        if ((await bookMarkedRefund(sb, provider, saleId, signal)) === "booked") booked.push(`${provider}:${saleId}`);
      } catch (err) {
        const fault = err instanceof Error ? err : new Error(String(err));
        console.error(`[refund-booking] daily check of ${provider} sale ${saleId} failed:`, fault.message);
        failed.push(`${provider}:${saleId}`);
        firstFault ??= fault;
      }
    }
  } finally {
    // Also when a later page of marks cannot be read: what was repaired until then is reported once, here.
    if (booked.length > 0) {
      reportPaymentFault(new Error(`refunds without their row were booked by the daily check: ${booked.join(", ")}`), {
        area: "ledger.refund_check",
        level: "warning",
        tags: { path: "missed_refund_booked" },
      });
    }
  }
  if (failed.length > 0) throw new Error(`refund check: ${failed.length} of ${checked} refunded sales could not be checked: ${failed.join(", ")}`, { cause: firstFault });
  return { marks_checked: checked, refunds_booked: booked.length };
}
