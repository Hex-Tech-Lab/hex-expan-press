/**
 * The daily check of buyers' own copies (ADR 0104): deletes the copies of sales that were refunded or whose contact is gone, and reports
 * every sale whose copy is still not made. Safe to repeat.
 */
import { reportPaymentFault } from "../../../payments/src/fault_reporter.ts";
import { copyRowDays, LINK_NOT_SENT, SaleArtifacts, type CopyChores } from "../../../payments/src/sale_artifacts.ts";
import { GLOBAL } from "../../../payments/src/settings_registry.ts";
import { budgetLeftMs } from "../../../payments/src/webhook_budget.ts";
import { markingSetupGaps } from "./marking_setup.ts";
import { getSupabaseAdmin } from "../../../payments/src/supabase_admin.ts";
import { getBuyerCopiesAdapter } from "../../adapters/storage/buyer_copies.adapter.ts";

/** Longer than the queue repeats a marking job. A job that was running when the row was closed can still store its file until then. */
const FILE_CAN_COME_BACK_MS = 86_400_000;
/** The last delete can start just before the deadline. It and the write after it get this long at most. */
const LAST_REMOVAL_MS = 30_000;
/** Rows of each kind in one run. The rest follows the next day. */
const AT_MOST = 200;

export interface BuyerCopiesCleaned {
  copies_closed: number;
  copy_files_deleted: number;
  copy_rows_deleted: number;
  copies_unfinished: number;
}

const names = (rows: { provider: string; sale_id: string }[]): string => rows.map((row) => `${row.provider}:${row.sale_id}`).join(", ");

/** `endBy` (epoch ms): when the caller has to be done, its last delete included. The clean-up takes watermark.job_budget_ms or what is left until then. */
export async function cleanUpBuyerCopies(now: Date = new Date(), endBy: number = Infinity): Promise<BuyerCopiesCleaned> {
  reportSetupGaps();
  const { enabled, file_retention_days, job_budget_ms, pending_alert_minutes } = GLOBAL.watermark;
  const sb = await getSupabaseAdmin();
  if (!sb) throw new Error("buyer copies: the daily check has no database client (SUPABASE_URL or SUPABASE_SECRET_KEY is not set)");
  const deadlineAt = Math.min(Date.now() + job_budget_ms, endBy - LAST_REMOVAL_MS);
  const rows = new SaleArtifacts(sb, AbortSignal.timeout(budgetLeftMs(deadlineAt)));
  const chores = await rows.closeEnded(
    { fileDays: file_retention_days, rowDays: copyRowDays(), alertMinutes: pending_alert_minutes, atMost: AT_MOST },
    now,
    { functionMayBeMissing: !enabled },
  );
  if (!chores) return { copies_closed: 0, copy_files_deleted: 0, copy_rows_deleted: 0, copies_unfinished: 0 };
  // First, so that a store that is down does not hide a buyer who waits for a book.
  // A young sale whose link is not sent yet is most likely being sent right now.
  const youngest = now.getTime() - pending_alert_minutes * 60_000;
  const unfinished = chores.unfinished.filter((row) => row.last_error !== LINK_NOT_SENT || Date.parse(row.created_at) < youngest);
  reportUnfinished(unfinished);
  // A file that is deleted at the last moment must still be written down, so that write has time of its own.
  const lateRows = new SaleArtifacts(sb, AbortSignal.timeout(budgetLeftMs(deadlineAt) + LAST_REMOVAL_MS));
  await deleteFiles(chores.files, lateRows, now, deadlineAt);
  return { copies_closed: chores.closed, copy_files_deleted: chores.files.length, copy_rows_deleted: chores.rows_deleted, copies_unfinished: unfinished.length };
}

/** Found by the daily check, or by running it by hand right after the switch was turned on, and not by the first buyer. */
function reportSetupGaps(): void {
  if (!GLOBAL.watermark.enabled) return;
  const gaps = markingSetupGaps();
  if (gaps.length === 0) return;
  reportPaymentFault(new Error(`marked copies are switched on, but this site is not ready for them: ${gaps.join("; ")}`), { area: "billing.buyer_copies", level: "error", tags: { path: "marking_setup" } });
}

function reportUnfinished(unfinished: CopyChores["unfinished"]): void {
  if (unfinished.length === 0) return;
  const list = unfinished.map((row) => `${row.provider}:${row.sale_id} ${row.status}${row.last_error ? ` (${row.last_error})` : ""}`).join(", ");
  reportPaymentFault(new Error(`${unfinished.length} paid sales whose buyer does not have the book yet: ${list}`), { area: "billing.buyer_copies", level: "error", tags: { path: "copy_unfinished" } });
}

/** One file that cannot be deleted does not stop the others. Files that are left at the deadline count as not deleted. Throws at the end, so the scheduler tries again. */
async function deleteFiles(files: CopyChores["files"], rows: SaleArtifacts, now: Date, deadlineAt: number): Promise<void> {
  if (files.length === 0) return;
  // Half of the time after the deadline is for the last delete, the other half for the write after it.
  const store = getBuyerCopiesAdapter(() => Math.min(GLOBAL.payments.sync_http_timeout_ms, LAST_REMOVAL_MS / 2));
  const failed: CopyChores["files"] = [];
  let firstFault: unknown;
  for (const file of files) {
    try {
      if (budgetLeftMs(deadlineAt) === 0) throw new Error("no time was left for this file");
      await store.remove(file.object_key);
      if (now.getTime() - Date.parse(file.purged_at) >= FILE_CAN_COME_BACK_MS) await rows.recordFileDeleted(file.provider, file.sale_id, now);
    } catch (err) {
      console.error(`[buyer-copies] the file of ${names([file])} was not deleted:`, err instanceof Error ? err.message : "unknown error");
      failed.push(file);
      firstFault ??= err;
    }
  }
  if (failed.length > 0) throw new Error(`buyer copies: ${failed.length} of ${files.length} files could not be deleted: ${names(failed)}`, { cause: firstFault });
}
