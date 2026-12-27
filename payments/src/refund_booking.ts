import type { SupabaseClient } from "@supabase/supabase-js";
import { reportPaymentFault } from "./fault_reporter.ts";
import { appendRefund, findRefundAsync, findSaleAsync, mirrorToLocalLedger } from "./ledger.ts";
import { type RefundMark, refundedInFullAt, refundMarkPages } from "./refund_mark.ts";
import { GLOBAL } from "./settings_registry.ts";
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
    await appendRefund({ provider, sale_id: saleId, ts: at }, undefined, LOWEST_FENCE, signal);
  } catch (err) {
    const fault = err instanceof Error ? err : new Error(String(err));
    const label = faultLabel(fault);
    console.error(`[refund-booking] write for ${provider} sale ${saleId} failed:`, label);
    // Another notice can have booked it in between, or the answer to our own write was lost. The row decides.
    if (await isBooked()) return "already_booked";
    throw fault;
  }
  return "booked";
}

/** What may be logged or reported of a fault: the text of a database can quote a row, and orders hold the buyer's hash and click id. */
function faultLabel(err: unknown): string {
  const fault: Error & { code?: string } = err instanceof Error ? err : new Error("not an error");
  return fault.code ? `${fault.name} ${fault.code}` : fault.name;
}

const keyOf = (provider: string, saleId: string): string => `${provider}:${saleId}`;

/** The marked sales of one page that have no refund row in the database. One lookup for the whole page. */
async function withoutRefundRow(sb: SupabaseClient, marks: readonly RefundMark[], signal: AbortSignal): Promise<RefundMark[]> {
  const { data, error } = await sb.from("orders").select("provider, sale_id").eq("event_type", "refund").in("sale_id", marks.map((mark) => mark.saleId)).abortSignal(signal);
  if (error) throw new Error(`refund check: lookup of refund rows failed (${error.code || "no code"})`);
  const booked = new Set((data ?? []).map((row) => keyOf(row.provider as string, row.sale_id as string)));
  return marks.filter((mark) => !booked.has(keyOf(mark.provider, mark.saleId)));
}

/**
 * The daily check: every sale marked as refunded in full must have its refund row. A missing one is booked now and reported, because
 * the webhook should have done it. A mark whose sale is not recorded is counted: there is nothing to take back. One sale that fails
 * does not stop the others. Throws when the database cannot be read, when the time is up, or at the end when a sale failed, so the
 * scheduler tries again.
 */
export async function bookMissedRefunds(
  signal: AbortSignal = AbortSignal.timeout(GLOBAL.payments.sync_http_timeout_ms),
): Promise<{ marks_checked: number; refunds_booked: number; marks_without_sale: number }> {
  const sb = await getSupabaseAdmin();
  if (!sb) throw new Error("refund check: service-role client unavailable");
  let checked = 0;
  let withoutSale = 0;
  const booked: string[] = [];
  const failed: string[] = [];
  let firstFault = "";
  try {
    for await (const marks of refundMarkPages(sb, signal)) {
      checked += marks.length;
      for (const { provider, saleId } of await withoutRefundRow(sb, marks, signal)) {
        try {
          const result = await bookMarkedRefund(sb, provider, saleId, signal);
          if (result === "booked") booked.push(keyOf(provider, saleId));
          if (result === "no_sale") withoutSale += 1;
        } catch (err) {
          const label = faultLabel(err);
          console.error(`[refund-booking] daily check of ${provider} sale ${saleId} failed:`, label);
          failed.push(keyOf(provider, saleId));
          firstFault ||= label;
        }
      }
    }
  } finally {
    // Also when a later page cannot be read: what was repaired until then is reported once, here.
    if (booked.length > 0) {
      reportPaymentFault(new Error(`refunds without their row were booked by the daily check: ${booked.join(", ")}`), {
        area: "ledger.refund_check",
        level: "warning",
        tags: { path: "missed_refund_booked" },
      });
    }
  }
  if (failed.length > 0) throw new Error(`refund check: ${failed.length} of ${checked} refunded sales could not be checked: ${failed.join(", ")} (${firstFault})`);
  return { marks_checked: checked, refunds_booked: booked.length, marks_without_sale: withoutSale };
}
