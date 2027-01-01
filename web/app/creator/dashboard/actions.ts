"use server";

import { redirect, unstable_rethrow } from "next/navigation";
import * as Sentry from "@sentry/nextjs";
import { createSsrClient } from "../../../src/lib/supabase-ssr";
import { clearPortalCookies, getVerifiedPortalSession } from "../../../src/lib/supabase-server";
import { EnvSettingsAdapter } from "../../../../src/adapters/settings/env_settings.adapter";
import { resolveCreatorProduct } from "../../../src/lib/creator-product";
import { portalConsentState } from "../../../src/lib/consent-chain";
import { c1CoversAll, loadReviewState } from "../../../src/lib/review-state";
import { loadCreatorConsentRows } from "../../../src/lib/creator-consents";
import { readAgreement } from "../../../src/lib/agreement-in-force";
import { reportAuthFault, reportUnlessVisitorRejection } from "../../../src/lib/auth-faults";
import { siteOrigin } from "../../../../src/config/site";
import { toError } from "../../../src/lib/error-reporting";
import { AgreementNotReadyError } from "../../../../src/domain/esign/agreement_not_ready";
import { SignerEmailUnavailableError } from "../../../../src/domain/esign/signer_email_unavailable";
import { SignerNameUnavailableError } from "../../../../src/domain/esign/signer_name_unavailable";
import { SupabaseAdapter } from "../../../../src/adapters/database/supabase.adapter";
import { createEsignEnvelopeUseCase } from "../../../../src/use_cases/create_esign_envelope";

/**
 * Server Action: sign out of the creator portal — revokes the session at
 * the Supabase auth server (real token invalidation, not just a cookie
 * delete), then clears every portal auth cookie and redirects.
 */
export async function signOutAction(): Promise<void> {
  try {
    const supabase = await createSsrClient();
    const { error } = await supabase.auth.signOut();
    // signOut RESOLVES with an error on some revocation failures: report it, but clear the cookies regardless, because the
    // portal must never stay signed in on a revocation blip. A session that was already gone is not a fault.
    if (error) reportUnlessVisitorRejection("sign_out", error);
  } catch (err) {
    reportAuthFault("sign_out", err);
  }
  await clearPortalCookies();
  redirect("/creator/signin");
}

/**
 * Step 3 (Wave 6): creates the Firma publisher-agreement envelope for the
 * book the form names (resolveCreatorProduct) and redirects to the signing flow.
 *
 * Gate: the session is verified against the auth server with the explicit
 * access token (getVerifiedPortalSession), so a revoked session is refused.
 * The C3 envelope is created only when the creator-wide strict chain shows C1
 * and C2 both signed for that book, using the same rule as the
 * dashboard and the checkout gate (portalConsentState): one strict head per
 * kind, supersession resolved across the creator's complete history, and C2
 * approving the product's CURRENT release hash. No envelope is created while
 * a revenue agreement is in force. Firma errors surface as
 * dashboard error params, never as raw exceptions.
 */
export async function startPublisherAgreementAction(formData?: FormData): Promise<void> {
  const session = await getVerifiedPortalSession();
  if (!session) redirect("/creator/signin");
  const { supabase, user } = session;

  const { product, choices, scope, error: productError } = await resolveCreatorProduct<{
    id: string;
    creator_id: string | null;
    release_sha256: string | null;
  }>(supabase, "id, title, creator_id, release_sha256", formData?.get("productId"));
  if (productError) {
    console.error("[dashboard] products query failed:", productError.message);
    Sentry.captureException(toError(productError), { tags: { surface: "dashboard", query: "products" } });
    redirect("/creator/dashboard?error=load_failed");
  }
  if (choices) redirect("/creator/dashboard"); // shows the picker
  if (!product) {
    redirect("/creator/dashboard?error=no_product");
  }
  const back = (code: string): string => `/creator/dashboard${scope ? `${scope}&` : "?"}error=${code}`;

  // Creator-wide read: a successor on any product of this creator can supersede a row here.
  // A read error or a truncated history (safety cap) fails closed.
  const { rows, error: consentsError } = await loadCreatorConsentRows(supabase, product.creator_id);
  if (consentsError) {
    console.error("[dashboard] consents query failed:", consentsError.message);
    Sentry.captureException(toError(consentsError), { tags: { surface: "dashboard", query: "consents" } });
    redirect(back("load_failed"));
  }

  // C1 and C2 must each be the single strict head of their kind, given, and (C2) bound to the current release.
  const state = portalConsentState(rows, product.id, product.release_sha256);
  if (!state.hasC1 || !state.hasC2) {
    redirect(back("c2_required"));
  }
  // A question or an answer from after C1 is not covered by it. The pages then ask for the answer and for C1 again, so nothing is sent
  // before that.
  const review = await loadReviewState(supabase, product.id, rows);
  if (review.error) {
    console.error("[dashboard] review questions query failed:", review.error.message);
    Sentry.captureException(toError(review.error), { tags: { surface: "dashboard", query: "review_state" } });
    redirect(back("load_failed"));
  }
  if (!c1CoversAll(review.state)) redirect(back("c2_required"));

  // A page opened before signing, or a repeated request, must not mail a second contract while one is in force. A signature that is
  // not in force may be replaced: the consents page offers that after its explanation.
  const { agreement, error: agreementError } = await readAgreement(state.hasC3, product.creator_id, product.id);
  if (agreementError) {
    console.error("[dashboard] agreement check failed:", agreementError.message);
    Sentry.captureException(agreementError, { tags: { surface: "dashboard", query: "agreement" } });
    redirect(back("load_failed"));
  }
  if (agreement === "signed") redirect(`/creator/dashboard${scope}`);

  const productId = product.id;
  let hostUrl: string;
  try {
    hostUrl = siteOrigin();
  } catch (err) {
    console.error("[dashboard] site address missing:", err);
    Sentry.captureException(toError(err), { tags: { surface: "dashboard", query: "site_origin" } });
    redirect(back("esign"));
  }
  try {
    const result = await createEsignEnvelopeUseCase(
      { productId, userId: user.id, userEmail: user.email ?? "", hostUrl },
      new EnvSettingsAdapter(),
      new SupabaseAdapter(),
    );
    redirect(result.signUrl);
  } catch (err) {
    // redirect() unwinds by throwing NEXT_REDIRECT — it must pass through,
    // or a SUCCESSFUL envelope creation would be eaten by this catch and
    // misreported as an esign failure (caught in Wave 6 review 2026-09-29).
    unstable_rethrow(err); // re-throw Next navigation signals (redirect/notFound) untouched
    // Sentry already has it: the use case reports faults before the provider call, the e-sign router reports the rest.
    console.error("[dashboard] envelope creation failed:", err);
    if (err instanceof AgreementNotReadyError) redirect(back("agreement_missing"));
    if (err instanceof SignerEmailUnavailableError) redirect(back("email_missing"));
    if (err instanceof SignerNameUnavailableError) redirect(back(({ missing: "name_missing", other_person: "other_signer", unreadable: "preparing" } as const)[err.reason]));
    const causeStr = err instanceof Error && err.cause
      ? (typeof AggregateError !== "undefined" && err.cause instanceof AggregateError
          ? err.cause.errors.map((e) => (e instanceof Error ? e.message : String(e))).join(" ")
          : String(err.cause))
      : "";
    const msg = err instanceof Error ? `${err.message} ${causeStr}` : String(err);
    const hasStatus402 = (err as unknown as { status?: number })?.status === 402 ||
      (typeof AggregateError !== "undefined" && err instanceof Error && err.cause instanceof AggregateError &&
        err.cause.errors.some((e) => (e as unknown as { status?: number })?.status === 402));
    const isCreditError = hasStatus402 || /\b402\b|insufficient[ _]credits/i.test(msg);
    redirect(isCreditError ? back("credits") : back("esign"));
  }
}
