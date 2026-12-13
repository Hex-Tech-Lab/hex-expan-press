import { redirect } from "next/navigation";
import * as Sentry from "@sentry/nextjs";
import { getPortalSession } from "../../../src/lib/supabase-server";
import { selectCreatorProduct, productScopeQuery, type CreatorProductRef } from "../../../src/lib/creator-product";
import ProductPicker from "../product-picker";
import { portalConsentState } from "../../../src/lib/consent-chain";
import { loadCreatorConsentRows } from "../../../src/lib/creator-consents";
import { toError } from "../../../src/lib/error-reporting";
import DashboardClient from "./dashboard-client";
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

/** Journey state mapping (Wave 4 mandate, founder contract): the tracker
 * tracks LEGAL milestones only — it advances on signed consents regardless of
 * manuscript answer count; review progress lives on the Step 1 card status.
 *   Step 1 (Bio/Content)  — user exists, C1/C2 pending
 *   Step 2 (Legal/Assets) — C1+C2 signed, C3 pending
 *   Step 3 (Rev/Publish)  — C3 executed */
function computeJourneyStep(state: { hasC1: boolean; hasC2: boolean; hasC3: boolean }): 0 | 1 | 2 {
  return state.hasC3 ? 2 : state.hasC1 && state.hasC2 ? 1 : 0;
}

const ACTION_ERRORS = ["credits", "esign", "no_product", "c2_required", "load_failed", "choose_product"] as const;
type ActionError = (typeof ACTION_ERRORS)[number];

export default async function DashboardPage({
  searchParams,
}: {
  searchParams: Promise<{ error?: string; product?: string }>;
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

  // Profile and the selected book (audit C-01: the book is the `product` param, never the first one).
  const [profileRes, selection] = await Promise.all([
    supabase.from("profiles").select("full_name, email").eq("user_id", user.id).maybeSingle(),
    selectCreatorProduct<CreatorProductRef & { creator_id: string | null; release_sha256: string | null }>(
      supabase,
      "creator_id, release_sha256",
      params.product,
    ),
  ]);

  if (selection.kind === "choose" || selection.kind === "not_found") {
    return (
      <ProductPicker
        title={selection.kind === "choose" ? "Choose the book for your dashboard" : "That book isn't in your account"}
        body="Each book has its own steps, review and consents. Pick the one you want to work on."
        basePath="/creator/dashboard"
        products={selection.products}
      />
    );
  }

  const product = selection.kind === "selected" ? selection.product : null;
  const scopeQuery = productScopeQuery(selection);
  const productRes = { error: selection.kind === "error" ? selection.error : null };

  // Review items scoped to the primary product; consents are read creator-wide so supersession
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

  // Progress counts only the questions the review page serves: an unanchored question is hidden there
  // (review/page.tsx gate), so counting it here would make Step 1 impossible to complete.
  const itemIds = (itemsRes.data ?? []).filter((it) => anchorPageOf(it.anchor) !== null).map((it) => it.id);
  const answersRes =
    itemIds.length > 0
      ? await supabase
          .from("review_answers")
          .select("item_id, answered_at")
          .in("item_id", itemIds)
          .order("answered_at", { ascending: false })
          .limit(500)
      : { data: [], error: null };

  const failed = (
    [
      ["profiles", profileRes],
      ["products", productRes],
      ["review_items", itemsRes],
      ["review_answers", answersRes],
      ["consents", consentsRes],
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
      <div className="mx-auto max-w-[680px] px-5 py-12" role="alert">
          <h1 className="font-sans text-2xl font-bold text-[#2B2520]">We couldn&apos;t load your dashboard.</h1>
          <p className="mt-2 text-sm text-[#6E5F53]">
            This looks like a temporary problem on our side — your work is safe. Please reload in a moment.
          </p>
          <a
            href="/creator/dashboard"
            className="mt-5 inline-block rounded-lg border border-[#EADFD1] px-4 py-2 text-sm font-semibold text-[#6E5F53] hover:bg-[#F3ECDF]"
          >
            Reload dashboard
          </a>
        </div>
    );
  }

  const name = profileRes.data?.full_name || user.email || "";
  const email = profileRes.data?.email || user.email || "";
  // Mirror the review page's data model: the creator's first product, the
  // review items belonging to it, and answers counted as DISTINCT item_ids.
  const { answered, total } = reviewProgress(itemIds, (answersRes.data ?? []).map((a) => a.item_id));
  // NOTE: DB enum kind is C2_release_approval (the legacy HTML checked a
  // non-existent "C2_marketing_release" — step 2 could never complete there).
  // Same rule and product binding as the consents page, esign_done and checkout.
  const state = portalConsentState(consentsRes.data ?? [], product?.id ?? "", product?.release_sha256);
  const { hasC1, hasC2, hasC3 } = state;

  const journeyActive = computeJourneyStep({ hasC1, hasC2, hasC3 });

  const clientActionError =
    actionError && actionError !== "c2_required" ? actionError : undefined;

  return (
    <>
      {actionError === "c2_required" && (
        <div className="mx-auto max-w-[680px] px-5 pt-8">
          <p
            className="mb-3.5 rounded-xl border border-[#EADFD1] bg-[#F3ECDF] p-[var(--space-4)] text-[length:var(--font-size-sm)] font-medium text-[#8A4B2D]"
            role="alert"
          >
            Please approve the release (step 2) before signing the publisher agreement.
          </p>
        </div>
      )}
      <DashboardClient
        name={name}
        email={email}
        answersCount={answered}
        answersTarget={total}
        hasC1={hasC1}
        hasC2={hasC2}
        hasC3={hasC3}
        journeyActive={journeyActive}
        actionError={clientActionError}
        productId={product?.id ?? null}
        scopeQuery={scopeQuery}
      />
    </>
  );
}

