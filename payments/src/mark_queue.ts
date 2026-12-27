/** Puts the marking job of one sale in the queue (ADR 0104). QStash keeps it and repeats it until the job route answers 2xx. */
import { createHash } from "node:crypto";
import { Client } from "@upstash/qstash";
import { GLOBAL, markCopyUrl } from "./settings_registry.ts";
import { settleByDeadline } from "./webhook_budget.ts";

/** No email and no name: the job reads the buyer from sale_contacts. */
export interface MarkCopyJob {
  provider: string;
  saleId: string;
  productAlias: string;
}

/**
 * Resolves only when QStash has accepted the job. `trigger` names the event that asks for it: QStash drops a second message with the
 * same id for a while, so a new event for the same sale needs another trigger. `deadlineAt`: when the caller has to answer its provider.
 */
export async function queueMarkCopy(job: MarkCopyJob, trigger: string, deadlineAt: number = Infinity): Promise<void> {
  const token = process.env.QSTASH_TOKEN;
  if (!token) throw new Error("QSTASH_TOKEN is not set: the marking job cannot be queued");
  const { job_retries, queue_publish_timeout_ms } = GLOBAL.watermark;
  // One attempt: the payment provider repeats the whole webhook when this one fails.
  const client = new Client({ token, baseUrl: GLOBAL.retention.qstash_url, devMode: false, retry: false });
  const published = client.publishJSON({
    url: markCopyUrl(),
    body: { provider: job.provider, saleId: job.saleId, productAlias: job.productAlias } satisfies MarkCopyJob,
    retries: job_retries,
    // A hash, because QStash limits the length and the characters of this id.
    deduplicationId: `mark-${createHash("sha256").update(JSON.stringify([job.provider, job.saleId, trigger])).digest("hex")}`,
  });
  // The SDK takes no deadline. When this one passes, the job may still arrive; a second run of the same job is harmless.
  const until = Math.min(deadlineAt, Date.now() + queue_publish_timeout_ms);
  await settleByDeadline(published, until, () => new Error("QStash did not accept the marking job in time"));
}
