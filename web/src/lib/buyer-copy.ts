import type { SupabaseClient } from "@supabase/supabase-js";
import { dbFault } from "../../../payments/src/db_fault";
import { GLOBAL } from "../../../payments/src/settings_registry";
import { getBuyerCopiesAdapter, type BuyerCopiesAdapter } from "../../../src/adapters/storage/buyer_copies.adapter";
import { buyerRead } from "./buyer-read";

/** "deleted": the copy's time is over or the sale was refunded. "fault": the buyer is owed the copy and cannot have it now. */
export type BuyerCopyAnswer = { url: string } | { deleted: true } | { fault: string; detail: string };

/**
 * The address of the buyer's own copy (ADR 0104). Asked only for a link that says it serves one. Any answer without a copy is a fault:
 * the shared file never takes its place.
 */
export async function buyerCopyUrl(sb: SupabaseClient, link: { sale_id: string; product_id: string }): Promise<BuyerCopyAnswer> {
  // The link does not name the provider. Two providers with the same sale id and product give two rows, which is an error here, not a guess.
  const { data: row, error } = await buyerRead(
    sb.from("sale_artifacts").select("status, object_key").eq("sale_id", link.sale_id).eq("product_id", link.product_id),
  ).maybeSingle();
  if (error) return { fault: "copy_lookup_failed", detail: `sale_artifacts lookup failed: ${dbFault(error)}` };
  if (!row) return { fault: "copy_row_missing", detail: "the link serves a buyer's own copy, but the sale has no sale_artifacts row" };
  if (row.status === "purged") return { deleted: true };
  if (row.status !== "built" || !row.object_key) return { fault: "copy_not_built", detail: `the buyer's copy is ${row.status}` };
  let store: BuyerCopiesAdapter;
  let there: boolean;
  try {
    store = getBuyerCopiesAdapter(() => GLOBAL.payments.buyer_db_read_timeout_ms);
    there = await store.exists(row.object_key);
  } catch (err) {
    // The store's errors never hold the signed address (buyer_copies.adapter.ts).
    return { fault: "copy_store_failed", detail: err instanceof Error ? err.message : "unknown error" };
  }
  if (!there) return { fault: "copy_object_missing", detail: "the row says the copy is built, but the store has no such object" };
  return { url: store.downloadUrl(row.object_key, GLOBAL.delivery.signed_url_seconds) };
}
