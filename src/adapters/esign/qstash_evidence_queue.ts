import { Client } from "@upstash/qstash";
import { ESIGN_CONFIG, esignJobUrl } from "../../config/esign.ts";
import type { EsignEvidenceJob, EsignEvidenceQueue } from "../../domain/esign/evidence_queue.ts";

/** Publishes evidence jobs to Upstash QStash, which keeps a job and repeats it until the job route answers 2xx. */
export class QstashEvidenceQueue implements EsignEvidenceQueue {
  async enqueue(job: EsignEvidenceJob, trigger: string): Promise<void> {
    const token = process.env.QSTASH_TOKEN;
    if (!token) throw new Error("QSTASH_TOKEN is not set: the e-sign evidence job cannot be queued");
    // One attempt: the sender (Firma, or the daily check's own QStash schedule) repeats the whole call when this one fails.
    const client = new Client({ token, baseUrl: ESIGN_CONFIG.qstash_url, devMode: false, retry: false });
    const published = client.publishJSON({
      url: esignJobUrl("complete"),
      body: job,
      retries: ESIGN_CONFIG.evidence_job_retries,
      // QStash refuses ":" and spaces here. Envelope ids are [A-Za-z0-9_-] (table esign_envelopes); anything else is replaced.
      deduplicationId: `esign-${job.provider}-${job.envelopeId}-${trigger}`.replace(/[^A-Za-z0-9_-]/g, "_"),
    });
    // The SDK takes no deadline. When this one passes, the job may still arrive; a second delivery of the same job is harmless.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`QStash did not accept the e-sign evidence job within ${ESIGN_CONFIG.queue_publish_timeout_ms} ms`)), ESIGN_CONFIG.queue_publish_timeout_ms);
    });
    try {
      await Promise.race([published, deadline]);
    } finally {
      clearTimeout(timer);
    }
  }
}
