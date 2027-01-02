"use server";

import * as Sentry from "@sentry/nextjs";
import { revalidatePath } from "next/cache";
import { getVerifiedPortalSession } from "../../../src/lib/supabase-server";
import { answerIsConfirmed } from "../../../src/lib/confirmed-answer";
import { creatorContact } from "../../../src/lib/creator-contact";
import { toError } from "../../../src/lib/error-reporting";
import { anchorPageOf } from "../../../src/lib/review-anchor";
import { ANSWER_MAX_CHARS } from "../../../src/lib/review-answer-limit";

export interface SubmitAnswerResult {
  ok: boolean;
  error?: string;
}

const alreadyConfirmed = (): string => `You have already confirmed this answer. To change it, please write to ${creatorContact()}.`;

/**
 * Persist one review answer (Wave 6.1). Auth is the ssr HttpOnly session
 * (fail-closed); the write goes through the submit_review_answer RPC under
 * the caller's RLS identity — the client never touches the table directly.
 */
export async function submitReviewAnswerAction(
  itemId: string,
  choice: string | null,
  freeText: string | null,
): Promise<SubmitAnswerResult> {
  // Writes are gated on a server-verified session (revocation-safe). An expired session is a normal event, so it is not reported.
  const session = await getVerifiedPortalSession();
  if (!session) return { ok: false, error: "Your session expired — reload the page to sign in again." };
  const trimmedChoice = choice?.trim() || null;
  const trimmedText = freeText?.trim() || null;
  if (!trimmedChoice && !trimmedText) return { ok: false, error: "Choose an option or write the correct fact first." };
  if ((trimmedText?.length ?? 0) > ANSWER_MAX_CHARS) return { ok: false, error: `Your answer is too long. Please keep it to ${ANSWER_MAX_CHARS.toLocaleString("en-US")} characters or fewer, or write to ${creatorContact()}.` };

  // The review page serves only anchored questions, but submit_review_answer checks only that the item exists
  // and belongs to the caller. Refuse an unanchored item here, so it cannot be answered by id.
  const { data: item, error: itemError } = await session.supabase
    .from("review_items")
    .select("anchor, product_id")
    .eq("id", itemId)
    .maybeSingle();
  if (itemError) {
    console.error("[review] review_items anchor read failed:", itemError.message);
    Sentry.captureException(toError(itemError), { tags: { surface: "review", query: "review_items" } });
    return { ok: false, error: "Could not save your answer — please try again." };
  }
  if (!item || anchorPageOf(item.anchor) === null) {
    // The page never shows such a question, so it changed after the page was opened, or its id was guessed.
    console.warn(`[review] answer refused: the question is ${item ? "not anchored" : "not found"}`);
    Sentry.captureException(new Error("review answer refused: the question is not available"), {
      level: "warning",
      tags: { surface: "review", reason: item ? "not_anchored" : "not_found" },
    });
    return { ok: false, error: "This question is not available to answer." };
  }

  // The page offers no change after the creator has confirmed the answers. An older tab still can, so it is refused here too.
  const signed = await answerIsConfirmed(session.supabase, itemId, item.product_id);
  if (signed.error) {
    console.error("[review] confirmed-answer check failed:", signed.error.message);
    Sentry.captureException(toError(signed.error), { tags: { surface: "review", query: "confirmed_answer" } });
    return { ok: false, error: "Could not save your answer — please try again." };
  }
  if (signed.confirmed) return { ok: false, error: alreadyConfirmed() };

  const { error } = await session.supabase.rpc("submit_review_answer", {
    item_id: itemId,
    choice: trimmedChoice,
    free_text: trimmedText,
  });
  if (error) {
    // Signed for in the same moment, in another tab or by another person of this creator (migration 20261231030000).
    if (error.code === "23514" && error.message.includes("already signed for")) return { ok: false, error: alreadyConfirmed() };
    console.error("[review] submit_review_answer failed:", error.message);
    Sentry.captureException(toError(error), { tags: { surface: "review", query: "submit_review_answer" } });
    // A rule of the database refused the answer, so the same answer is refused each time: the question changed after the page was opened.
    if (error.code === "23514") {
      revalidatePath("/creator/review");
      return { ok: false, error: `This question changed after you opened the page, so your answer was not saved. Please copy your text, reload the page and answer again. If you see this again, write to ${creatorContact()}.` };
    }
    return { ok: false, error: "Could not save your answer — please try again." };
  }
  // The dashboard Step 1 status derives from review_answers — refresh it.
  revalidatePath("/creator/dashboard");
  return { ok: true };
}
