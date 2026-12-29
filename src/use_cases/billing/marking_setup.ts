/** What a site needs before watermark.enabled may be true (ADR 0104). Every gap at once, by name, and never a value. */
import { loadBuyerMarkKey } from "../../../payments/src/buyer_mark.ts";
import { GLOBAL, markCopyUrl, saleContactsCaptureOn } from "../../../payments/src/settings_registry.ts";
import { getBuyerCopiesAdapter } from "../../adapters/storage/buyer_copies.adapter.ts";

export const OVERLAP = "watermark.job_budget_ms must be below payments.webhook_lock_ttl_seconds, or two runs of one job can overlap";
export const jobEndsBeforeItsLock = (): boolean => GLOBAL.watermark.job_budget_ms < GLOBAL.payments.webhook_lock_ttl_seconds * 1000;

/** maxDuration of web/app/api/billing/mark-copy/route.ts, which Next.js reads there as a literal. */
export const JOB_ROUTE_MS = 300_000;

export function markingSetupGaps(env: Record<string, string | undefined> = process.env): string[] {
  const gaps: string[] = [];
  for (const need of [() => loadBuyerMarkKey(env), () => getBuyerCopiesAdapter(() => 1, env), () => markCopyUrl()]) {
    try {
      need();
    } catch (err) {
      console.error("[marking-setup]", err instanceof Error ? err.name : "unknown");
      gaps.push(err instanceof Error ? err.message : "unknown error");
    }
  }
  // The token queues the job, and the job's route checks the signature with the two keys.
  for (const name of ["QSTASH_TOKEN", "QSTASH_CURRENT_SIGNING_KEY", "QSTASH_NEXT_SIGNING_KEY"]) {
    if (!env[name]?.trim()) gaps.push(`${name} is not set`);
  }
  const copies = env.R2_COPIES_BUCKET_NAME?.trim();
  if (copies && copies === (env.R2_BUCKET_NAME?.trim() || env.CLOUDFLARE_R2_BUCKET?.trim())) gaps.push("R2_COPIES_BUCKET_NAME is the bucket of the release files: buyers' copies need a bucket of their own");
  if (!saleContactsCaptureOn()) gaps.push("payments.sale_contacts_capture_enabled is off");
  // Each of these is allowed by itself.
  const { delivery, payments, watermark } = GLOBAL;
  if (watermark.file_retention_days <= delivery.link_ttl_days) gaps.push("watermark.file_retention_days must be above delivery.link_ttl_days, or a copy is deleted while its link still works");
  if (!jobEndsBeforeItsLock()) gaps.push(OVERLAP);
  // A run whose time is over still writes down its fault, with sync_http_timeout_ms of its own.
  if (watermark.job_budget_ms + payments.sync_http_timeout_ms >= JOB_ROUTE_MS) gaps.push("watermark.job_budget_ms and payments.sync_http_timeout_ms must together be below the 300 s of the job's route, or a fault is not written down");
  return gaps;
}
