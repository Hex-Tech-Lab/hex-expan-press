"use server";

import * as Sentry from "@sentry/nextjs";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { getVerifiedPortalSession } from "../../../src/lib/supabase-server";
import { resolveCreatorProduct } from "../../../src/lib/creator-product";
import { releaseFileSha256 } from "../../../src/lib/release-file";
import { clientIp } from "../../../src/lib/client-ip";
import { normalizeSha256 } from "../../../src/lib/consent-chain";
import { toError } from "../../../src/lib/error-reporting";
import { isFullLegalName } from "../../../../src/domain/esign/legal_name.ts";
import { consentTextVersion } from "../../../../payments/src/settings_registry.ts";
import { getSupabaseAdmin } from "../../../../payments/src/supabase_admin.ts";
import { creatorContact } from "../../../src/lib/creator-contact.ts";

export interface ConsentFormState {
  ok?: boolean;
  error?: string;
}

/** Only these two are user-signable; C3 comes exclusively from the Firma webhook. */
const SIGNABLE_KINDS = { C1: "C1_data_accuracy", C2: "C2_release_approval" } as const;
const ZEROS_HASH = "0".repeat(64);

/**
 * Record a creator consent (C1/C2) — Wave 6.1 port of the legacy static
 * signing page whose localStorage-token auth broke in Wave 5. The ssr
 * HttpOnly session is the only credential. The server records the consent for
 * that session's person (submit_consent with the secret key), with the IP and
 * user agent of this request. The database keeps both only from the server:
 * a creator who calls submit_consent directly could write anything there
 * (migration 20270102090000).
 */
export async function signConsentAction(_prev: ConsentFormState, formData: FormData): Promise<ConsentFormState> {
  // Writes are gated on a server-verified session (revocation-safe), not the local JWT hydrate.
  const session = await getVerifiedPortalSession();
  if (!session) redirect("/creator/signin");

  const rawKind = String(formData.get("kind") ?? "");
  if (rawKind !== SIGNABLE_KINDS.C1 && rawKind !== SIGNABLE_KINDS.C2) {
    return { error: "Unknown consent type." };
  }

  // Legal signature: the same rule decides whether the name can go on the agreement.
  const typedName = String(formData.get("typedName") ?? "").trim();
  if (!isFullLegalName(typedName)) {
    return { error: "Please type your full legal name — first and last name, as in your passport." };
  }

  const { product, choices, error: productError } = await resolveCreatorProduct<{ id: string; release_sha256: string | null; release_path: string | null }>(
    session.supabase,
    "id, release_sha256, release_path",
    formData.get("productId"),
  );
  if (productError) {
    console.error("[consents] products query failed:", productError.message);
    Sentry.captureException(toError(productError), { tags: { surface: "consents", query: "products" } });
    return { error: "Could not record your consent — please try again." };
  }
  if (choices) return { error: "Please go back to your dashboard, choose the book you are signing for, then sign again." };
  if (!product) {
    // The consents page shows no form without a product, so it was unlinked after the page was opened.
    console.warn("[consents] consent refused: no product is linked to the account");
    Sentry.captureException(new Error("consent refused: no product is linked to the account"), { level: "warning", tags: { surface: "consents", reason: "no_product" } });
    return { error: `No product is linked to your account yet — contact ${creatorContact()}.` };
  }

  // The version on record must be that of the words on the page. It differs when the page was opened before a new wording went live, or
  // when the setting names a version these cards do not show; the second stays until someone corrects it, so it is reported.
  const shown = formData.get("textVersion");
  if (shown !== consentTextVersion()) {
    console.warn("[consents] consent refused: the page showed another wording");
    Sentry.captureException(new Error("consent refused: the wording on the page is not the released version"), { level: "warning", tags: { surface: "consents", reason: "text_version" } });
    revalidatePath("/creator/consents");
    return { error: `The text of this consent changed after you opened this page, so nothing was signed. Please reload the page, read the text and sign again. If you see this message again, contact ${creatorContact()}.` };
  }

  // C2 approves a specific release PDF — it must bind to that file's real hash
  // (the submit_consent RPC enforces the same rule). C1 has no document.
  let documentSha256 = ZEROS_HASH;
  if (rawKind === SIGNABLE_KINDS.C2) {
    const sha = normalizeSha256(product.release_sha256);
    if (!sha || !product.release_path?.trim()) {
      return { error: "Your final release file isn't ready to approve yet — check back here when it is ready." };
    }
    // The creator approves the file the page showed. When another file took its place since, nothing is signed.
    if (normalizeSha256(formData.get("releaseSha256")) !== sha) {
      console.warn("[consents] C2 refused: the release file changed after the page was opened");
      revalidatePath("/creator/consents");
      return { error: "Your release file changed after you opened this page. Please read the new file, then sign again." };
    }
    // The fingerprint on record must be that of the stored file, which is the file the page linked to.
    const stored = await releaseFileSha256(product.release_path);
    if (stored.error || stored.sha256 !== sha) {
      const fault = stored.error ?? new Error("C2 refused: the stored release file does not have the recorded SHA-256");
      console.error("[consents] release file check failed:", fault.message);
      Sentry.captureException(fault, { tags: { surface: "consents", query: "release_file_check" }, extra: { productId: product.id } });
      // A wrong file stays wrong until someone replaces it; only a failed read can pass by itself.
      return stored.error
        ? { error: `Could not check your release file, so nothing was signed. Please try again later or contact ${creatorContact()}.` }
        : { error: `Your release file is not the one on record, so nothing was signed. Please contact ${creatorContact()}.` };
    }
    documentSha256 = sha;
  }

  const h = await headers();
  const ip = clientIp(h);
  const userAgent = h.get("user-agent") ?? "";
  const authProvider = session.user.app_metadata?.provider ?? "email";

  const admin = await getSupabaseAdmin();
  if (!admin) {
    console.error("[consents] the database key of the server is not set");
    Sentry.captureException(new Error("consent not recorded: SUPABASE_URL or SUPABASE_SECRET_KEY is not set"), { tags: { surface: "consents", query: "submit_consent", kind: rawKind } });
    return { error: "Could not record your consent — please try again." };
  }
  const { error } = await admin.rpc("submit_consent", {
    p_product_id: product.id,
    p_kind: rawKind,
    p_decision: "given",
    p_text_version: consentTextVersion(),
    p_document_sha256: documentSha256,
    p_typed_name: typedName,
    p_ip: ip,
    p_user_agent: userAgent,
    p_auth_provider: authProvider,
    p_user_id: session.user.id,
  });
  if (error) {
    console.error("[consents] submit_consent failed:", error.message);
    Sentry.captureException(toError(error), { tags: { surface: "consents", query: "submit_consent", kind: rawKind } });
    // The page offers C1 only when every question has an answer; a question was added since it was opened (migration 20261231030000).
    if (error.code === "23514") revalidatePath("/creator/consents");
    if (error.code === "23514" && error.message.endsWith("review questions are still open")) {
      return { error: "There is a question about your book without an answer, so nothing was signed. Please answer it first, then sign." };
    }
    // A rule of the database refused what was sent (check_violation), so the same consent is refused each time.
    if (error.code === "23514") {
      return { error: `Your consent could not be recorded, and nothing was signed. Please contact ${creatorContact()}.` };
    }
    return { error: "Could not record your consent — please try again." };
  }

  // Dashboard journey + this page derive from consents — refresh both.
  revalidatePath("/creator/consents");
  revalidatePath("/creator/dashboard");
  return { ok: true };
}
