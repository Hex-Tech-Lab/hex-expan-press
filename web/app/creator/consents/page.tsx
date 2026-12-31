import type { Metadata } from "next";
import { redirect } from "next/navigation";
import * as Sentry from "@sentry/nextjs";
import { GLOBAL } from "../../../../payments/src/settings_registry";
import { creatorContact } from "../../../src/lib/creator-contact";
import { getVerifiedPortalSession } from "../../../src/lib/supabase-server";
import { resolveCreatorProduct } from "../../../src/lib/creator-product";
import { normalizeSha256, portalConsentState } from "../../../src/lib/consent-chain";
import { loadCreatorConsentRows } from "../../../src/lib/creator-consents";
import { readAgreement } from "../../../src/lib/agreement-in-force";
import { loadReviewState } from "../../../src/lib/review-state";
import { releaseFileLink } from "../../../src/lib/release-file";
import { toError } from "../../../src/lib/error-reporting";
import { BrandButton, BrandFooter, BrandFrame, BrandWordmark } from "../../../src/components/brand/brand";
import BookPicker from "../book-picker";
import ConsentCards, { type ConsentCardsProps } from "./consent-cards";

export const metadata: Metadata = {
  title: "Legal Consents · ExpanPress",
  robots: { index: false, follow: false }, // authenticated surface
};

/**
 * Legal consents (Wave 6.1, RSC — replaces the orphaned legacy static page).
 * Session = ssr HttpOnly cookie, fail-closed server redirect. Reads run
 * under the caller's RLS identity. What is shown as signed follows the same
 * rule as /api/billing/checkout (strict chain head, creator-wide supersession,
 * C2 bound to the product's current release hash), so a button that checkout
 * would refuse is never offered as "done" and a button is offered whenever
 * the release needs signing again.
 */
export default async function ConsentsPage({ searchParams }: { searchParams: Promise<{ product?: string | string[] }> }) {
  // This page hands out a link to an unpublished book, so a revoked session is refused at once.
  const session = await getVerifiedPortalSession();
  if (!session) {
    redirect("/creator/signin");
  }
  const { supabase } = session;

  // Product first (its owner scopes the consent chain), then the owner's complete chain.
  const productRes = await resolveCreatorProduct<{ id: string; title: string; creator_id: string | null; release_sha256: string | null; release_path: string | null }>(
    supabase,
    "id, title, creator_id, release_sha256, release_path",
    (await searchParams).product,
  );
  const product = productRes.product;
  if (productRes.error) {
    console.error("[consents] products query failed:", productRes.error.message);
    Sentry.captureException(toError(productRes.error), { tags: { surface: "consents", query: "products" } });
    return (
      <ConsentNotice
        title="We couldn't load your consents."
        body={`This looks like a temporary problem on our side — please reload in a moment, or contact ${creatorContact()}.`}
      />
    );
  }

  if (productRes.choices) return <BookPicker path="/creator/consents" books={productRes.choices} />;

  // A creator without a book yet is a normal state, not a fault.
  if (!product) {
    return (
      <ConsentNotice
        title="No consents to sign yet."
        body="Once your book is ready for your approval, the consents will appear here."
      />
    );
  }

  const { rows, error: consentsError } = await loadCreatorConsentRows(supabase, product.creator_id);
  if (consentsError) {
    console.error("[consents] consents query failed:", consentsError.message);
    Sentry.captureException(toError(consentsError), { tags: { surface: "consents", query: "consents" } });
    return (
      <ConsentNotice
        title="We couldn't load your consent states."
        body="Please reload in a moment — your progress is safe."
      />
    );
  }

  const review = await loadReviewState(supabase, product.id, rows);
  if (review.error) {
    console.error("[consents] review questions query failed:", review.error.message);
    Sentry.captureException(toError(review.error), { tags: { surface: "consents", query: "review_state" } });
    return (
      <ConsentNotice
        title="We couldn't check your answers."
        body="Please reload in a moment — your progress is safe."
      />
    );
  }

  const state = portalConsentState(rows, product.id, product.release_sha256);

  const { agreement, error: agreementError } = await readAgreement(state.hasC3, product.creator_id, product.id);
  if (agreementError) {
    console.error("[consents] agreement check failed:", agreementError.message);
    Sentry.captureException(agreementError, { tags: { surface: "consents", query: "agreement" } });
    return (
      <ConsentNotice
        title="We couldn't load your agreement status."
        body="Please reload in a moment — your progress is safe."
      />
    );
  }

  const releaseSha256 = normalizeSha256(product.release_sha256);
  let release: ConsentCardsProps["release"] = null;
  if (releaseSha256 && product.release_path?.trim()) {
    // Without the link nobody can read what they approve, so the card then offers nothing to sign.
    const { url, error } = await releaseFileLink(product.release_path);
    if (error) {
      console.error("[consents] release file link failed:", error.message);
      Sentry.captureException(error, { tags: { surface: "consents", query: "release_file_link" } });
    }
    release = { sha256: releaseSha256, fileName: product.release_path.split("/").pop() ?? "", url };
  }

  return (
    <ConsentCards
      productId={product.id}
      scope={productRes.scope}
      bookTitle={product.title}
      release={release}
      hasC1={state.hasC1 && review.state.later === 0}
      laterAnswers={state.hasC1 && review.state.later > 0}
      openQuestions={review.state.open}
      questionsWithheld={review.state.withheld}
      hasC2={state.hasC2}
      hasC3={agreement === "signed"}
      agreementNotInForce={agreement === "not_in_force"}
      supportEmail={creatorContact()}
      legalEmail={GLOBAL.email.legal}
    />
  );
}

function ConsentNotice({ title, body }: { title: string; body: string }) {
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
