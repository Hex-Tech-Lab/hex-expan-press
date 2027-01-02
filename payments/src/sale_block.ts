/**
 * May this book be sold right now? The rule lives in the database (launch_block_reason): the same one that guards the launch, and that the
 * checkout route enforces. This module only asks it, for the two places that did not know the answer:
 *   - the checkout page, so that it offers no form the route would refuse;
 *   - the booking of a paid sale, so that a person learns of a sale that no consent or agreement covers (a buyer can still pay on a page
 *     of the payment provider that was opened before). The money is taken by then, so the buyer gets the book and nothing is refused.
 */
import { GLOBAL } from "./settings_registry.ts";
import { reportPaymentFault } from "./fault_reporter.ts";
import { dbFault } from "./db_fault.ts";
import { errorNames } from "./error_names.ts";
import { getSupabaseAdmin } from "./supabase_admin.ts";

/** reason null: the book may be sold. checked false: the database gave no answer, and the caller decides what that means. fault says why, in
 *  words without anybody's data. */
export type SaleBlock = { checked: true; reason: string | null } | { checked: false; fault: string };

type ProductKey = { id: string } | { store_product_id: string };

/** Never throws. Its reads end after payments.buyer_db_read_timeout_ms, or earlier with the caller's own signal. */
export async function saleBlock(key: ProductKey, signal?: AbortSignal): Promise<SaleBlock> {
  try {
    const supabase = await getSupabaseAdmin();
    if (!supabase) return { checked: false, fault: "no database client" };
    const own = AbortSignal.timeout(GLOBAL.payments.buyer_db_read_timeout_ms);
    const until = signal ? AbortSignal.any([own, signal]) : own;
    const [column, value] = "id" in key ? (["id", key.id] as const) : (["store_product_id", key.store_product_id] as const);
    const product = await supabase.from("products").select("id, creator_id, release_sha256").eq(column, value).abortSignal(until).maybeSingle();
    if (product.error) return { checked: false, fault: `product read: ${dbFault(product.error)}` };
    if (!product.data) return { checked: false, fault: "product not found" };
    const { id, creator_id, release_sha256 } = product.data as { id: string; creator_id: string | null; release_sha256: string | null };
    const answer = await supabase
      .rpc("launch_block_reason", { p_product_id: id, p_creator_id: creator_id, p_release_sha256: release_sha256 })
      .abortSignal(until);
    if (answer.error) return { checked: false, fault: `rule: ${dbFault(answer.error)}` };
    if (answer.data === null) return { checked: true, reason: null };
    // Anything but a reason in words is no answer: it must not read as "may be sold".
    return typeof answer.data === "string" && answer.data !== "" ? { checked: true, reason: answer.data } : { checked: false, fault: "unexpected answer of the rule" };
  } catch (err) {
    return { checked: false, fault: errorNames(err) };
  }
}

/**
 * Tells a person about a paid sale of a book that may not be sold. Called before the sale is written: after it, a crash would send the
 * provider's retry down the recorded-sale path and lose the report. Never throws and never holds the sale up for longer than the reads.
 */
export async function reportSaleOfBlockedBook(sale: { saleId: string; provider: string; storeProductId: string }, signal?: AbortSignal): Promise<void> {
  const block = await saleBlock({ store_product_id: sale.storeProductId }, signal);
  if (block.checked && block.reason === null) return;
  reportPaymentFault(
    new Error(
      block.checked
        ? `sale ${sale.saleId} of '${sale.storeProductId}' was paid although the book may not be sold: ${block.reason}. It is booked and delivered; decide about the creator's share and close the book`
        : `sale ${sale.saleId} of '${sale.storeProductId}': could not check whether the book may be sold: ${block.fault}`,
    ),
    {
      area: "billing.booking",
      level: block.checked ? "error" : "warning",
      tags: { path: block.checked ? "sold_while_blocked" : "sale_block_unchecked", provider: sale.provider },
    },
  );
}
