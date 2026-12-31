import type { SupabaseClient } from "@supabase/supabase-js";
import { strictChainHead, type PortalConsentRow } from "./consent-chain";
import { loadCreatorConsentRows } from "./creator-consents";

const C1 = "C1_data_accuracy";

/** A time of the database in microseconds. Date.parse alone drops the last three digits, and an answer from the same millisecond as the
 *  signature would then count otherwise than in the database. NaN when it cannot be read. */
function microseconds(time: string | null | undefined): number {
  const beyond = /\.\d{3}(\d{1,3})/.exec(time ?? "")?.[1] ?? "";
  return Date.parse(time ?? "") * 1000 + Number.parseInt(beyond.padEnd(3, "0"), 10);
}

/**
 * When the creator signed that the answers about this book are right, in microseconds, or null while that does not stand. An answer from
 * before that moment is not changed any more: the signature would stand under another one. A signature without a readable time closes all.
 */
export function answersConfirmedAt(rows: PortalConsentRow[], productId: string): number | null {
  const head = strictChainHead(rows, productId, C1);
  if (head?.decision !== "given") return null;
  const at = microseconds(head.signed_at);
  return Number.isNaN(at) ? Infinity : at;
}

/** Whether an answer of this time stands under the signature. An answer without a readable time counts as signed for. */
export function isSignedFor(answeredAt: string | null | undefined, confirmedAt: number | null): boolean {
  if (confirmedAt === null) return false;
  const at = microseconds(answeredAt);
  return Number.isNaN(at) || at <= confirmedAt;
}

/** The time of answersConfirmedAt, read under the caller's own rights. A read that fails is an error, never "not confirmed". */
export async function readConfirmedAt(
  supabase: SupabaseClient,
  creatorId: string | null | undefined,
  productId: string,
): Promise<{ at: number | null; error: { message: string } | null }> {
  const { rows, error } = await loadCreatorConsentRows(supabase, creatorId, { kinds: [C1] });
  return error ? { at: null, error } : { at: answersConfirmedAt(rows, productId), error: null };
}

/** Whether the creator signed for an answer to this question. The oldest one decides: once one is signed for, a newer one that slipped
 *  in does not open the question again. A question without an answer is open. */
export async function answerIsConfirmed(
  supabase: SupabaseClient,
  itemId: string,
  productId: string,
): Promise<{ confirmed: boolean; error: { message: string } | null }> {
  const answer = await supabase.from("review_answers").select("answered_at").eq("item_id", itemId).order("answered_at", { ascending: true }).limit(1);
  if (answer.error) return { confirmed: false, error: answer.error };
  if (!answer.data) return { confirmed: false, error: { message: "review_answers returned neither rows nor an error" } };
  if (answer.data.length === 0) return { confirmed: false, error: null };
  const product = await supabase.from("products").select("creator_id").eq("id", productId).maybeSingle();
  if (product.error) return { confirmed: false, error: product.error };
  const { at, error } = await readConfirmedAt(supabase, product.data?.creator_id, productId);
  return error ? { confirmed: false, error } : { confirmed: isSignedFor(answer.data[0].answered_at, at), error: null };
}
