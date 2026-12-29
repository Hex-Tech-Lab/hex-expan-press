/**
 * The job behind POST /api/billing/mark-copy (ADR 0104): makes the buyer's own copy of one sale, then sends the download link.
 * The row of the sale decides everything here. The settings switch and the product are not asked again: both can have changed since the sale.
 */
import { BuyerCopyError, makeBuyerCopy, type BuyerCopyDeps, type CopyRow } from "../../../payments/src/buyer_copy.ts";
import type { DeliveryOutcome } from "../../../payments/src/delivery.ts";
import { DeliveryBlockedError } from "../../../payments/src/delivery_errors.ts";
import type { MarkCopyJob } from "../../../payments/src/mark_queue.ts";

export type MarkCopyFault = "row_missing" | "no_contact" | "email_refused" | "product_changed" | "tries_used_up" | BuyerCopyError["code"];

/** Another run gives the same result, so the queue must stop and an operator has to look. */
export class MarkCopyStoppedError extends Error {
  override name = "MarkCopyStoppedError";
  constructor(
    readonly code: MarkCopyFault,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}

/** The fault was found, but the write of it to the row failed. The caller can write it once more. */
export class FaultNotWrittenError extends Error {
  override name = "FaultNotWrittenError";
  constructor(
    readonly code: MarkCopyFault,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}

export interface MarkBuyerCopyDeps extends BuyerCopyDeps {
  readRow(): Promise<CopyRow | null>;
  recordFailed(code: MarkCopyFault): Promise<unknown>;
  saleRefunded(): Promise<boolean>;
  /** The stored address of the buyer, or null when there is none. */
  buyerEmail(): Promise<string | null>;
  /** Sends the link once per sale, however often it is called. The link it writes serves only the buyer's own copy. */
  deliver(buyerEmail: string, productId: string): Promise<DeliveryOutcome>;
  /** The link is sent. Clears a fault an earlier run left on the row. */
  recordSent(): Promise<void>;
  /** True when the queue will not repeat this job after a failure. */
  lastTry: boolean;
}

/** "closed": the sale was refunded or its copy was deleted, so there is nothing to send. */
export type MarkCopyOutcome = "done" | "closed";

export async function markBuyerCopy(job: MarkCopyJob, deps: MarkBuyerCopyDeps): Promise<MarkCopyOutcome> {
  try {
    return await run(job, deps);
  } catch (err) {
    if (err instanceof BuyerCopyError && err.code === "copy_purged") return "closed";
    const stopped = asStopped(err, deps.lastTry);
    if (!stopped) throw err;
    if (stopped.code !== "row_missing") {
      await deps.recordFailed(stopped.code).catch((cause: unknown) => {
        throw new FaultNotWrittenError(stopped.code, `${stopped.message}; and that could not be written to its row`, { cause });
      });
    }
    throw stopped;
  }
}

async function run(job: MarkCopyJob, deps: MarkBuyerCopyDeps): Promise<MarkCopyOutcome> {
  const row = await deps.readRow();
  if (!row) throw new MarkCopyStoppedError("row_missing", `sale ${job.saleId} has no sale_artifacts row, which is written before the job is queued`);
  // A refunded sale gets no copy and no link. A row that is already closed still goes on, because it can name a copy to delete.
  if (row.status !== "purged" && (await deps.saleRefunded())) return "closed";
  await makeBuyerCopy(row, deps);
  const email = await deps.buyerEmail();
  if (!email) throw new MarkCopyStoppedError("no_contact", `sale ${job.saleId} has no stored buyer address, so its link cannot be sent`);
  // Asks for a refund again, after the link is written and before anything is sent.
  if ((await deps.deliver(email, row.product_id)) === "refunded") return "closed";
  await deps.recordSent();
  return "done";
}

function asStopped(err: unknown, lastTry: boolean): MarkCopyStoppedError | null {
  if (err instanceof MarkCopyStoppedError) return err;
  if (err instanceof BuyerCopyError && err.lasting) return new MarkCopyStoppedError(err.code, err.message, { cause: err });
  if (err instanceof DeliveryBlockedError && err.httpStatus === 422) return new MarkCopyStoppedError(err.reason === "product_changed" ? "product_changed" : "email_refused", err.message, { cause: err });
  // The queue gives up now. Without this the row would stay pending, and only the daily check would find it.
  if (lastTry) return new MarkCopyStoppedError("tries_used_up", `the last try failed: ${err instanceof Error ? err.message : "unknown error"}`, { cause: err });
  return null;
}
