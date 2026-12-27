/** What a site needs before watermark.enabled may be true (ADR 0104). Every gap at once, by name, and never a value. */
import { loadBuyerMarkKey } from "../../../payments/src/buyer_mark.ts";
import { markCopyUrl, saleContactsCaptureOn } from "../../../payments/src/settings_registry.ts";
import { getBuyerCopiesAdapter } from "../../adapters/storage/buyer_copies.adapter.ts";

export function markingSetupGaps(env: Record<string, string | undefined> = process.env): string[] {
  const gaps: string[] = [];
  for (const need of [() => loadBuyerMarkKey(env), () => getBuyerCopiesAdapter(1, env), () => markCopyUrl()]) {
    try {
      need();
    } catch (err) {
      gaps.push(err instanceof Error ? err.message : "unknown error");
    }
  }
  if (!env.QSTASH_TOKEN?.trim()) gaps.push("QSTASH_TOKEN is not set");
  if (!saleContactsCaptureOn()) gaps.push("payments.sale_contacts_capture_enabled is off");
  return gaps;
}
