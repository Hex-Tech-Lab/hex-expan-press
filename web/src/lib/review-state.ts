import type { SupabaseClient } from "@supabase/supabase-js";
import { answersConfirmedAt, isSignedFor } from "./confirmed-answer";
import type { PortalConsentRow } from "./consent-chain";
import { anchorPageOf } from "./review-anchor";

const PAGE_SIZE = 500;
const SAFETY_CAP = 5000;

export interface AnswerRow {
  item_id: string;
  choice: string | null;
  free_text: string | null;
  answered_at: string;
}
type ReadError = { message: string };

/** Every answer to these questions, the newest first. A cut or empty-handed read is an error: a missing answer would open a closed question. */
export async function loadReviewAnswers(supabase: SupabaseClient, itemIds: string[]): Promise<{ rows: AnswerRow[]; error: ReadError | null }> {
  const rows: AnswerRow[] = [];
  if (itemIds.length === 0) return { rows, error: null };
  for (let offset = 0; offset < SAFETY_CAP; offset += PAGE_SIZE) {
    const { data, error } = await supabase
      .from("review_answers")
      .select("item_id, choice, free_text, answered_at")
      .in("item_id", itemIds)
      .order("answered_at", { ascending: false })
      .order("id", { ascending: false })
      .range(offset, offset + PAGE_SIZE - 1);
    if (error) return { rows: [], error };
    if (!data) return { rows: [], error: { message: "the database returned neither rows nor an error" } };
    rows.push(...(data as AnswerRow[]));
    if (data.length < PAGE_SIZE) return { rows, error: null };
  }
  return { rows: [], error: { message: "answer history exceeds the safety cap" } };
}

export interface ReviewState {
  /** The questions the review page shows: those that point to a page. */
  shown: string[];
  /** The book has questions, but none of them is shown yet. */
  withheld: boolean;
  /** Shown questions without an answer. The database refuses consent C1 while there is one (migration 20261231030000). */
  open: number;
  /** Shown questions the creator answered only after signing C1. A new C1 covers them. */
  later: number;
}

export function reviewState(items: { id: string; anchor: unknown }[], answers: AnswerRow[], consents: PortalConsentRow[], productId: string): ReviewState {
  const shown = items.filter((item) => anchorPageOf(item.anchor) !== null).map((item) => item.id);
  const confirmedAt = answersConfirmedAt(consents, productId);
  const answered = new Set(answers.map((answer) => answer.item_id));
  const signedFor = new Set(answers.filter((answer) => isSignedFor(answer.answered_at, confirmedAt)).map((answer) => answer.item_id));
  return {
    shown,
    withheld: items.length > 0 && shown.length === 0,
    open: shown.filter((id) => !answered.has(id)).length,
    later: confirmedAt === null ? 0 : shown.filter((id) => answered.has(id) && !signedFor.has(id)).length,
  };
}

/** C1 covers every question that is there now. The agreement is sent only then. */
export const c1CoversAll = (state: ReviewState): boolean => state.open === 0 && state.later === 0 && !state.withheld;

/** The fault of a list of questions that reached the read limit: questions may be missing from it. */
export const cutListFault = (rows: unknown[] | null | undefined): ReadError | null =>
  (rows?.length ?? 0) >= PAGE_SIZE ? { message: "the list of questions may be cut" } : null;

/** The state of one book's questions, read under the caller's own rights. */
export async function loadReviewState(
  supabase: SupabaseClient,
  productId: string,
  consents: PortalConsentRow[],
): Promise<{ state: ReviewState; error: null } | { state: null; error: ReadError }> {
  const items = await supabase.from("review_items").select("id, anchor").eq("product_id", productId).limit(PAGE_SIZE);
  if (items.error || !items.data) return { state: null, error: items.error ?? { message: "the database returned neither rows nor an error" } };
  const cut = cutListFault(items.data);
  if (cut) return { state: null, error: cut };
  const answers = await loadReviewAnswers(supabase, items.data.map((item) => item.id));
  return answers.error ? { state: null, error: answers.error } : { state: reviewState(items.data, answers.rows, consents, productId), error: null };
}
