/** What a site needs before watermark.enabled may be true (ADR 0104). Every gap at once, by name, and never a value. */
import { loadBuyerMarkKey } from "../../../payments/src/buyer_mark.ts";
import { GLOBAL, markCopyUrl, saleContactsCaptureOn } from "../../../payments/src/settings_registry.ts";
import { getBuyerCopiesAdapter } from "../../adapters/storage/buyer_copies.adapter.ts";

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
  if (!saleContactsCaptureOn()) gaps.push("payments.sale_contacts_capture_enabled is off");
  // Each of these is allowed by itself.
  const { retention, delivery, watermark, payments } = GLOBAL;
  if (retention.buyer_contact_days <= delivery.link_ttl_days) gaps.push("retention.buyer_contact_days must be above delivery.link_ttl_days, or a copy is deleted while its link still works");
  if (watermark.job_budget_ms >= payments.webhook_lock_ttl_seconds * 1000) gaps.push("watermark.job_budget_ms must be below payments.webhook_lock_ttl_seconds, or two runs of one job can overlap");
  return gaps;
}
