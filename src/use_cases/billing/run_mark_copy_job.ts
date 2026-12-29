/** Joins the marking job to the real database, stores, lock and mail (ADR 0104). What the job does is in mark_buyer_copy.ts. */
import { loadBuyerMarkKey } from "../../../payments/src/buyer_mark.ts";
import { deliverSaleForWebhook } from "../../../payments/src/delivery.ts";
import { DeliveryPendingError } from "../../../payments/src/delivery_errors.ts";
import { storedBuyerEmail } from "../../../payments/src/ledger.ts";
import type { MarkCopyJob } from "../../../payments/src/mark_queue.ts";
import { saleIsRefunded } from "../../../payments/src/refund_mark.ts";
import { readAtMost } from "../../../payments/src/release_bytes.ts";
import { SaleArtifacts } from "../../../payments/src/sale_artifacts.ts";
import { GLOBAL } from "../../../payments/src/settings_registry.ts";
import { getSupabaseAdmin } from "../../../payments/src/supabase_admin.ts";
import { budgetLeftMs, settleByDeadline } from "../../../payments/src/webhook_budget.ts";
import { WebhookInFlightError, withIdempotencyLock } from "../../../payments/src/webhook_core.ts";
import { getBuyerCopiesAdapter } from "../../adapters/storage/buyer_copies.adapter.ts";
import { getDeliveryStorageAdapter } from "../../adapters/storage/r2.adapter.ts";
import { FaultNotWrittenError, markBuyerCopy, type MarkCopyOutcome, MarkCopyStoppedError } from "./mark_buyer_copy.ts";
import { jobEndsBeforeItsLock, OVERLAP } from "./marking_setup.ts";

const MIB = 1024 * 1024;

type Run = { tries: number; lastTry: boolean };

export async function runMarkCopyJob(job: MarkCopyJob, run: Run): Promise<MarkCopyOutcome> {
  const sb = await getSupabaseAdmin();
  if (!sb) throw new Error("the marking job has no database client (SUPABASE_URL or SUPABASE_SECRET_KEY is not set)");
  // Its own time: a run that ends because its time is over must still be able to say so.
  const recordFailed = (code: string) => lateRows(sb).recordFailed(job.provider, job.saleId, code, run.tries);
  try {
    return await runWithDatabase(job, run, sb, recordFailed);
  } catch (err) {
    // A stopped job has written its row. When another run holds the lock, that one does.
    if (!run.lastTry || err instanceof MarkCopyStoppedError || err instanceof WebhookInFlightError) throw err;
    // The queue gives up now, before the work on the row began or because its time was over. Work that was cut off can still finish: it may
    // build and send from a failed row too, and then clears this fault.
    await recordFailed(err instanceof FaultNotWrittenError ? err.code : "tries_used_up").catch((cause: unknown) => {
      throw new Error(`${err instanceof Error ? err.message : "unknown error"}; and that could not be written to its row`, { cause });
    });
    throw err;
  }
}

/** For what is written at the end of a run, when the time of the run itself can be over. */
const lateRows = (sb: ConstructorParameters<typeof SaleArtifacts>[0]) => new SaleArtifacts(sb, AbortSignal.timeout(GLOBAL.payments.sync_http_timeout_ms));

async function runWithDatabase(job: MarkCopyJob, run: Run, sb: NonNullable<Awaited<ReturnType<typeof getSupabaseAdmin>>>, recordFailed: (code: string) => Promise<unknown>): Promise<MarkCopyOutcome> {
  if (!jobEndsBeforeItsLock()) throw new Error(OVERLAP);
  const { job_budget_ms, max_source_mb, key_version, placement_count } = GLOBAL.watermark;
  const deadlineAt = Date.now() + job_budget_ms;
  const key = loadBuyerMarkKey();
  // Past the deadline a request ends at once, so a run that was cut off stores nothing late.
  const store = getBuyerCopiesAdapter(() => budgetLeftMs(deadlineAt));
  const { provider, saleId } = job;
  const signal = AbortSignal.timeout(job_budget_ms);
  const rows = new SaleArtifacts(sb, signal);
  const releases = getDeliveryStorageAdapter(sb, GLOBAL.delivery.bucket);

  const work = (fence: number | undefined): Promise<MarkCopyOutcome> =>
    markBuyerCopy(job, {
      readRow: () => rows.read(provider, saleId),
      saleRefunded: () => saleIsRefunded(sb, saleId, signal, provider),
      readRelease: async (path) => {
        const url = await releases.createSignedDownloadUrl(path, GLOBAL.delivery.signed_url_seconds);
        if (!url) throw new Error("the release file has no address to read it from");
        return readAtMost(url, max_source_mb * MIB, budgetLeftMs(deadlineAt));
      },
      store,
      recordMark: (mark) => rows.recordMark(provider, saleId, mark),
      recordBuilt: (objectKey) => rows.recordBuilt(provider, saleId, objectKey, new Date()),
      recordSent: () => lateRows(sb).recordSent(provider, saleId),
      recordFailed,
      buyerEmail: () => storedBuyerEmail(provider, saleId, signal),
      deliver: (buyerEmail, productId) =>
        deliverSaleForWebhook({
          provider,
          saleId,
          productAlias: job.productAlias,
          buyerEmail,
          copyOfProduct: productId,
          ...(fence !== undefined ? { fence } : {}),
          // Nobody waits for this answer, so the short time of a webhook does not apply.
          deadlineAt: Math.min(deadlineAt, Date.now() + GLOBAL.payments.sync_http_timeout_ms),
        }),
      key,
      keyVersion: key_version,
      placementCount: placement_count,
      lastTry: run.lastTry,
    });

  // Not the webhook's lock: that one stays taken for minutes after a sale is booked, and the job would wait for it. Every link of a
  // marked sale is sent from here, so this lock and its fence are the only ones that send needs.
  let outcome: MarkCopyOutcome = "closed";
  await withIdempotencyLock(`${GLOBAL.payments.webhook_lock_sale_prefix}mark:${provider}:${saleId}`, async (fence) => {
    const run = work(fence);
    // A run that is cut off here still goes on for a while. The lock is held until it ends, so the next try does not work beside it.
    const settled = run.then(
      () => undefined,
      (err: unknown) => (err instanceof DeliveryPendingError ? err.backgroundWork : undefined),
    );
    outcome = await settleByDeadline(run, deadlineAt, () => new DeliveryPendingError(saleId, new Error(`the marking job took longer than ${job_budget_ms} ms`), settled));
    // Without `recorded` the lock is freed at once.
    return { status: 200, payload: { ok: true } };
  });
  return outcome;
}
