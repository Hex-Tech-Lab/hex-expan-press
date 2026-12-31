import type { SupabaseClient } from "@supabase/supabase-js";
import { portalConsentState } from "./consent-chain";
import { loadCreatorConsentRows } from "./creator-consents";

/**
 * Whether this question was answered and the creator has signed that the answers are right. Such an answer is not changed any more: the
 * signature would stand under another one. A question that was added later and has no answer yet stays open.
 * Read under the caller's own rights. A read that fails is returned as an error, never as "not confirmed".
 */
export async function answerIsConfirmed(
  supabase: SupabaseClient,
  itemId: string,
  productId: string,
): Promise<{ confirmed: boolean; error: { message: string } | null }> {
  const answer = await supabase.from("review_answers").select("id").eq("item_id", itemId).limit(1);
  if (answer.error) return { confirmed: false, error: answer.error };
  if (!answer.data?.length) return { confirmed: false, error: null };
  const product = await supabase.from("products").select("creator_id").eq("id", productId).maybeSingle();
  if (product.error) return { confirmed: false, error: product.error };
  const consents = await loadCreatorConsentRows(supabase, product.data?.creator_id, { kinds: ["C1_data_accuracy"] });
  if (consents.error) return { confirmed: false, error: consents.error };
  return { confirmed: portalConsentState(consents.rows, productId, null).hasC1, error: null };
}
