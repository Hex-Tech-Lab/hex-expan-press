import { redirect } from "next/navigation";
import * as Sentry from "@sentry/nextjs";
import { creatorContact } from "../../../src/lib/creator-contact";
import { getPortalSession } from "../../../src/lib/supabase-server";
import { resolveCreatorProduct } from "../../../src/lib/creator-product";
import { portalConsentState } from "../../../src/lib/consent-chain";
import { loadCreatorConsentRows } from "../../../src/lib/creator-consents";
import { readAgreement } from "../../../src/lib/agreement-in-force";
import { toError } from "../../../src/lib/error-reporting";
import { BrandButton, BrandFooter, BrandFrame, BrandWordmark } from "../../../src/components/brand/brand";
import BookPicker from "../book-picker";
import DashboardClient from "./dashboard-client";
import { cutListFault, loadReviewAnswers, reviewState, shownIds } from "../../../src/lib/review-state";
import { reviewProgress } from "./progress";
import { anchorPageOf } from "../../../src/lib/review-anchor";
import type { Metadata } from "next";

export const metadata: Metadata = {
  title: "Creator Portal · ExpanPress",
  robots: { index: false, follow: false }, // authenticated surface
};

/**
 * Creator dashboard — RSC (Wave 4), auth hardened (Wave 5).
 *
 * Wave 5: the only session source is the @supabase/ssr HttpOnly cookie
 * (written server-side by /auth/callback and the signin Server Actions).
 * The legacy AuthBridge localStorage->JWT-cookie path is retired — no
 * JS-readable token exists anymore. No valid cookie -> server-side redirect
 * to /creator/signin. No dashboard data is ever rendered without a verified
 * session: getPortalSession() verifies the JWT locally when valid for >60s
 * (no network round-trip; not revocation-safe) and otherwise validates online
 * via auth.getUser().
 */

const ACTION_ERRORS = ["credits", "esign", "no_product", "c2_required", "load_failed", "preparing", "name_missing", "other_signer", "email_missing", "agreement_missing"] as const;
type ActionError = (typeof ACTION_ERRORS)[number];

export default async function DashboardPage({
  searchParams,
}: {
  searchParams: Promise<{ error?: string; product?: string | string[] }>;
}) {
  // Single auth path: ssr-format HttpOnly cookie -> locally verified JWT (>60s TTL) or auth.getUser() fallback.
  const session = await getPortalSession();
  if (!session) {
    redirect("/creator/signin");
  }

  // Step 3 Server Action failures land back here as ?error= — validated
  // against the known codes so arbitrary query strings stay inert.
  const params = await searchParams;
  const actionError = ACTION_ERRORS.includes(params.error as ActionError)
    ? (params.error as ActionError)
    : undefined;

  const { user, supabase } = session;

  // Profile and the chosen book first
  const [profileRes, productRes] = await Promise.all([
    supabase.from("profiles").select("full_name, email").eq("user_id", user.id).maybeSingle(),
    resolveCreatorProduct<{ id: string; creator_id: string | null; release_sha256: string | null }>(
      supabase,
      "id, title, creator_id, release_sha256",
      params.product,
    ),
  ]);

  const product = productRes.product;

  // Review items scoped to that book; consents are read creator-wide so supersession
  // resolves the same way checkout resolves it (see portalConsentState).
  const [itemsRes, consentsLoad] = product
    ? await Promise.all([
        supabase
          .from("review_items")
          .select("id, product_id, code, anchor")
          .eq("product_id", product.id)
          .order("code", { ascending: true })
          .limit(500),
        loadCreatorConsentRows(supabase, product.creator_id),
      ])
    : [{ data: [], error: null }, { rows: [], error: null }];
  const consentsRes = { data: consentsLoad.rows, error: consentsLoad.error };

  const answersRes = await loadReviewAnswers(supabase, shownIds(itemsRes.data ?? []));
  // Progress counts only the questions the review page serves: an unanchored question is hidden there
  // (review/page.tsx gate), so counting it here would make Step 1 impossible to complete.
  const review = reviewState(itemsRes.data ?? [], answersRes.rows, consentsRes.data, product?.id ?? "");

  // Same rule and product binding as the consents page, esign_done and checkout.
  const { hasC1, hasC2, hasC3 } = portalConsentState(consentsRes.data, product?.id ?? "", product?.release_sha256);
  const agreementRes = await readAgreement(hasC3, product?.creator_id ?? null, product?.id ?? "");
  const signed = agreementRes.agreement === "signed";

  const failed = (
    [
      ["profiles", profileRes],
      ["products", productRes],
      ["review_items", { error: itemsRes.error ?? cutListFault(itemsRes.data) }],
      ["review_answers", answersRes],
      ["consents", consentsRes],
      ["agreement", agreementRes],
    ] as const
  ).filter(([, res]) => res.error);
  if (failed.length > 0) {
    // A query failure must never read as "no progress" — render a recoverable
    // error state and capture for observability instead of fake-empty data.
    for (const [label, res] of failed) {
      const err = res.error;
      if (!err) continue;
      console.error(`[dashboard] ${label} query failed:`, err.message);
      Sentry.captureException(toError(err), { tags: { surface: "dashboard", query: label } });
    }
    return (
      <BrandFrame outerClassName="justify-between">
        <header className="flex items-center justify-between">
          <BrandWordmark href="/" label="ExpanPress home" />
        </header>
        <main className="mx-auto w-full max-w-[680px] glass-card card-shadow rounded-[32px] border-[1.5px] border-[#fff2e4] p-6 sm:p-8" role="alert">
          <h1 className="text-2xl font-bold text-gray-900">We couldn&apos;t load your dashboard.</h1>
          <p className="mt-2 text-sm text-gray-700">
            This looks like a temporary problem on our side — your work is safe. Please reload in a moment.
          </p>
          <BrandButton variant="secondary" href="/creator/dashboard" className="mt-5 px-4 py-2">
            Reload dashboard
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

  // After the faults above: without a chosen book only the profile was read, and its fault must not pass unseen.
  if (productRes.choices) return <BookPicker path="/creator/dashboard" books={productRes.choices} />;

  const name = profileRes.data?.full_name || user.email || "";
  const email = profileRes.data?.email || user.email || "";
  // Mirror the review page's data model: the chosen book, the
  // review items belonging to it, and answers counted as DISTINCT item_ids.
  const { answered, total } = reviewProgress(review.shown, answersRes.rows.map((a) => a.item_id));
  // NOTE: DB enum kind is C2_release_approval (the legacy HTML checked a
  // non-existent "C2_marketing_release" — step 2 could never complete there).

  const clientActionError =
    actionError && actionError !== "c2_required" ? actionError : undefined;

  return (
    <DashboardClient
      name={name}
      email={email}
      supportEmail={creatorContact()}
      answersCount={answered}
      answersTarget={total}
      questionsWithheld={review.withheld}
      // A question the creator answered after signing C1 needs a new C1, so that step is open again.
      hasC1={hasC1 && review.later === 0}
      hasC2={hasC2}
      hasC3={signed}
      agreementNotInForce={agreementRes.agreement === "not_in_force"}
      productId={product?.id ?? ""}
      scope={productRes.scope}
      actionError={clientActionError}
      c2RequiredBanner={actionError === "c2_required"}
    />
  );
}

