import type { Metadata } from "next";
import * as Sentry from "@sentry/nextjs";
import { redirect } from "next/navigation";
import { isSignedFor, readConfirmedAt } from "../../../src/lib/confirmed-answer";
import { creatorContact } from "../../../src/lib/creator-contact";
import { toError } from "../../../src/lib/error-reporting";
import { naturalCode } from "../../../src/lib/natural-code";
import { anchorPageOf } from "../../../src/lib/review-anchor";
import { cutListFault, loadReviewAnswers, savedChoiceKey } from "../../../src/lib/review-state";
import { getVerifiedPortalSession } from "../../../src/lib/supabase-server";
import { resolveCreatorProduct } from "../../../src/lib/creator-product";
import { releaseFileLink } from "../../../src/lib/release-file";
import { BrandButton, BrandFooter, BrandFrame, BrandWordmark } from "../../../src/components/brand/brand";
import BookPicker from "../book-picker";
import ReviewClient from "./review-client";

export const metadata: Metadata = {
  title: "Manuscript Review · ExpanPress",
  robots: { index: false, follow: false }, // authenticated surface
};


export interface ReviewItemView {
  id: string;
  code: string;
  kind: string;
  question: string;
  options: { key: string; label: string }[];
  anchorPage: number | null;
}

/**
 * Manuscript review (Wave 6.1, RSC — replaces the orphaned legacy static
 * page whose localStorage-token auth broke in Wave 5). The session is the
 * ssr HttpOnly cookie (fail-closed server redirect); every table read runs
 * under the caller's RLS identity: their product, its review items, their own
 * saved answers. The release file is exposed only as a short-lived link that
 * the server role makes from the release_path of that product.
 */
export default async function ReviewPage({ searchParams }: { searchParams: Promise<{ product?: string | string[] }> }) {
  // This page hands out a link to an unpublished book, so a revoked session is refused at once.
  const session = await getVerifiedPortalSession();
  if (!session) {
    redirect("/creator/signin");
  }
  const { supabase } = session;

  const productRes = await resolveCreatorProduct<{ id: string; slug: string; title: string; release_path: string | null; creator_id: string | null }>(
    supabase,
    "id, slug, title, release_path, creator_id",
    (await searchParams).product,
  );

  if (productRes.choices) return <BookPicker path="/creator/review" books={productRes.choices} />;
  const product = productRes.product;
  if (productRes.error) reportReadFault("products", productRes.error);
  if (productRes.error || !product) {
    return (
      <ReviewNotice
        title={productRes.error ? "We couldn't load your review." : "No review assigned to your account yet."}
        body={
          productRes.error
            ? "This looks like a temporary problem on our side — your work is safe. Please reload in a moment."
            : "Once your manuscript review is prepared, it will appear here."
        }
      />
    );
  }

  const itemsRes = await supabase
    .from("review_items")
    .select("id, code, kind, question, options, anchor, product_id")
    .eq("product_id", product.id)
    .order("code", { ascending: true })
    .limit(500);

  const itemsFault = listFault(itemsRes) ?? cutListFault(itemsRes.data);
  if (itemsFault) reportReadFault("review_items", itemsFault);
  const sortedItems = (itemsRes.data ?? []).sort((a, b) => naturalCode(a.code, b.code));
  // Gate: a question with no page anchor used to highlight page 1. Serve only anchored questions.
  const allItems = sortedItems.filter((it) => anchorPageOf(it.anchor) !== null);
  if (allItems.length < sortedItems.length) {
    const withheld = sortedItems.filter((it) => anchorPageOf(it.anchor) === null).map((it) => it.code);
    reportReadFault(
      "review_items_page",
      new Error(`${withheld.length} of ${sortedItems.length} questions withheld, no page in the book: ${withheld.join(", ")}`),
    );
  }

  if (itemsFault || sortedItems.length === 0) {
    return (
      <ReviewNotice
        title={itemsFault ? "We couldn't load your review items." : "No review items yet."}
        body={`Please reload in a moment, or contact ${creatorContact()} if this persists.`}
      />
    );
  }
  if (allItems.length === 0) {
    return (
      <ReviewNotice
        title="Your review questions are being checked."
        body="Each question is shown only once it points to its page in your book. Nothing is missing from your work."
      />
    );
  }

  const itemIds = allItems.map((it) => it.id);
  const [answersRes, pdfUrl] = await Promise.all([
    loadReviewAnswers(supabase, itemIds),
    // Short-lived link to the release file. Row level security decided the product read above; the server role makes the link.
    (async (): Promise<string | null> => {
      if (!product.release_path?.trim()) return null;
      const { url, error } = await releaseFileLink(product.release_path);
      if (error) reportReadFault("release_file_link", error);
      return url;
    })(),
  ]);

  // A failed answers read must not look like "nothing answered yet".
  const answersFault = answersRes.error;
  if (answersFault) {
    reportReadFault("review_answers", answersFault);
    return (
      <ReviewNotice
        title="We couldn't load your saved answers."
        body="Your work is safe — please reload in a moment."
      />
    );
  }

  const optionsOf = new Map(allItems.map((it) => [it.id, Array.isArray(it.options) ? (it.options as { key: string; label: string }[]) : []]));
  // First hit per item = most recent answer (resume parity with legacy).
  const saved = new Map<string, { choice: string | null; freeText: string | null; answeredAt: string }>();
  for (const a of answersRes.rows) {
    if (!saved.has(a.item_id)) saved.set(a.item_id, { choice: savedChoiceKey(optionsOf.get(a.item_id) ?? [], a.choice), freeText: a.free_text, answeredAt: a.answered_at });
  }

  // The answers that stand under the creator's signature are not changed any more. When that cannot be read, the page offers no change
  // of a saved answer and says that it could not check.
  const { at: confirmedAt, error: confirmedFault } = await readConfirmedAt(supabase, product.creator_id, product.id);
  if (confirmedFault) reportReadFault("consents", confirmedFault);
  // Every answer counts, not the newest only: a newer one that slipped in must not open a question the creator signed for.
  const signedFor = answersRes.rows.filter((a) => isSignedFor(a.answered_at, confirmedAt)).map((a) => a.item_id);
  const confirmed = confirmedFault ? "unknown" : [...new Set(signedFor)];

  const items: ReviewItemView[] = allItems.map((it) => {
    const anchorPage = anchorPageOf(it.anchor);
    return {
      id: it.id,
      code: it.code,
      kind: it.kind,
      question: it.question,
      options: optionsOf.get(it.id) ?? [],
      anchorPage,
    };
  });

  return (
    <ReviewClient
      items={items}
      saved={Object.fromEntries(saved)}
      pdfUrl={pdfUrl}
      pdfFailed={pdfUrl === null && !!product.release_path?.trim()}
      bookTitle={product.title}
      scope={productRes.scope}
      confirmed={confirmed}
      hasSigned={confirmedAt !== null}
      supportEmail={creatorContact()}
    />
  );
}

/** The error of a list read. A reply with neither rows nor an error is a fault too: an empty list arrives as []. */
function listFault(reply: { data: unknown; error: unknown }): unknown {
  return reply.error ?? (reply.data ? null : new Error("the database returned neither rows nor an error"));
}

/** The creator sees a notice, or the questions without the PDF; the fault itself goes to the log and to Sentry. */
function reportReadFault(query: string, err: unknown): void {
  const fault = toError(err);
  console.error(`[review] ${query} failed:`, fault.message);
  Sentry.captureException(fault, { tags: { surface: "review", query } });
}

function ReviewNotice({ title, body }: { title: string; body: string }) {
  return (
    <BrandFrame outerClassName="justify-between">
      <header className="flex items-center justify-between">
        <BrandWordmark href="/creator/dashboard" label="Creator dashboard" />
      </header>
      <main className="mx-auto w-full max-w-[680px] glass-card card-shadow rounded-[32px] border-[1.5px] border-[#fff2e4] p-6 sm:p-8" role="alert">
        <h1 className="text-2xl font-bold text-gray-900">{title}</h1>
        <p className="mt-2 text-base text-gray-700">{body}</p>
        <BrandButton variant="secondary" href="/creator/dashboard" className="mt-5 px-4 py-2">
          Back to dashboard
        </BrandButton>
      </main>
      <BrandFooter>
        <a href="/privacy.html" className="hover:text-gray-700 transition-colors">Privacy Policy</a>
        <a href="/terms.html" className="hover:text-gray-700 transition-colors">Terms of Service</a>
        <span>{creatorContact()}</span>
      </BrandFooter>
    </BrandFrame>
  );
}
