import * as Sentry from "@sentry/nextjs";
import { creatorContact } from "../../../../src/lib/creator-contact";
import { BrandButton, BrandFooter, BrandFrame, BrandWordmark } from "../../../../src/components/brand/brand";
import { getPortalSession } from "../../../../src/lib/supabase-server";
import { resolveCreatorProduct, type BookChoice } from "../../../../src/lib/creator-product";
import { portalConsentState } from "../../../../src/lib/consent-chain";
import { loadCreatorConsentRows } from "../../../../src/lib/creator-consents";
import { readAgreement } from "../../../../src/lib/agreement-in-force";
import { toError } from "../../../../src/lib/error-reporting";
import BookPicker from "../../book-picker";

/**
 * Post-signing return page (Wave 6.1, RSC): Firma redirects the creator
 * here after the publisher agreement is signed (create_esign_envelope
 * configures `${hostUrl}/creator/consents/esign_done`). Ported verbatim
 * from the legacy static esign_done.html so the configured return URL
 * resolves to a real route instead of a rewrite.
 *
 * The return URL is NOT proof of signing (anyone can open it, and the browser
 * can arrive before Firma's webhook lands). Completion is claimed only when the
 * agreement for the creator's product is in force; otherwise the page says the
 * signature is being finalised.
 */
// Explicitly dynamic: the page reads the session cookie. Without this, Next tries a
// static render at build, cookies() throws its dynamic-bailout signal, and
// readC3Status's catch swallowed it (logged as a false "C3 status check failed").
export const dynamic = "force-dynamic";

export const metadata = {
  title: "Agreement signing · ExpanPress",
  robots: { index: false, follow: false },
};

type C3Status = { signedBook: string; inForce: boolean } | "signed_out" | "no_book" | "pending" | "failed";

/** The books to choose from when the return address names none of several. */
async function readC3Status(wanted: unknown): Promise<C3Status | BookChoice[]> {
  try {
    const session = await getPortalSession();
    if (!session) return "signed_out";
    const read = (id?: unknown) =>
      resolveCreatorProduct<{ id: string; creator_id: string | null; release_sha256: string | null }>(session.supabase, "creator_id, release_sha256", id);
    const named = await read(wanted);
    // Firma does not document what its redirect does to an address that has a query already. When the id does not arrive intact, the only
    // book of a creator is still the right one. This page signs nothing.
    const { product, choices, error: productError } = named.choices?.length === 1 ? await read() : named;
    if (productError) {
      const error = toError(productError);
      console.error("[esign_done] products query failed:", error.message);
      Sentry.captureException(error, { tags: { surface: "esign_done", query: "products" } });
      return "failed";
    }
    if (choices) return choices;
    if (!product) return "no_book";
    // Same strict chain rule as checkout: a C3 superseded by a later refusal (even one on
    // another product) is not a recorded agreement. Only the C3 chain is read; the rule is per kind.
    const { rows, error: consentsError } = await loadCreatorConsentRows(session.supabase, product.creator_id, {
      kinds: ["C3_revenue_split"],
    });
    if (consentsError) {
      const error = toError(consentsError);
      console.error("[esign_done] consents query failed:", error.message);
      Sentry.captureException(error, { tags: { surface: "esign_done", query: "consents" } });
      return "failed";
    }
    const { hasC3 } = portalConsentState(rows, product.id, product.release_sha256);
    const { agreement, error: agreementError } = await readAgreement(hasC3, product.creator_id, product.id);
    if (agreementError) {
      console.error("[esign_done] agreement check failed:", agreementError.message);
      Sentry.captureException(agreementError, { tags: { surface: "esign_done", query: "agreement" } });
      return "failed";
    }
    return agreement === "none" ? "pending" : { signedBook: product.id, inForce: agreement === "signed" };
  } catch (err) {
    const error = toError(err);
    console.error("[esign_done] C3 status check failed:", error);
    Sentry.captureException(error, { tags: { surface: "esign_done", query: "c3" } });
    return "failed";
  }
}

export default async function EsignDonePage({ searchParams }: { searchParams: Promise<{ product?: string | string[] }> }) {
  const status = await readC3Status((await searchParams).product);
  if (Array.isArray(status)) return <BookPicker path="/creator/consents/esign_done" books={status} />;
  const signed = typeof status === "object" ? status : null;
  const recorded = signed?.inForce === true;
  const failed = status === "failed";
  const signedOut = status === "signed_out";
  const noBook = status === "no_book";
  const notInForce = signed?.inForce === false;
  const needsAction = failed || notInForce || signedOut || noBook;
  return (
    <BrandFrame outerClassName="justify-between">
      <header className="flex items-center justify-between">
        <BrandWordmark href="/creator/dashboard" label="Creator dashboard" />
      </header>
      <main className="mx-auto w-full max-w-[640px]">
        <div className="neu-card rounded-[32px] p-6 sm:p-8 text-center">
          <p
            className={`text-[40px] leading-none ${needsAction ? "text-[#8A4B2D]" : "text-[#2E7D5B]"}`}
            aria-hidden
          >
            {recorded ? "✓" : needsAction ? "!" : "…"}
          </p>
          <h1 className="mt-3 text-2xl sm:text-3xl font-bold tracking-tight text-gray-900">
            {recorded
              ? "Publishing agreement signed"
              : failed
                ? "We couldn't verify your signature status"
                : notInForce
                  ? "Your signature is recorded, but the agreement is not in force yet"
                  : signedOut
                    ? "Please sign in to see your agreement"
                    : noBook
                      ? "There is no book in this account"
                : "Finalising your signature"}
          </h1>
          {failed ? (
            <p className="mt-3 text-base text-[#8A4B2D]" role="alert">
              This looks like a temporary problem on our side — please reload this page in a moment to check again, or return to your dashboard.
            </p>
          ) : (
            <>
              <p className="mt-3 text-base text-gray-700">
                {recorded
                  ? "Thank you — the signed agreement has been recorded."
                  : notInForce
                    ? `Your book is not cleared for release by this signature. Nothing is lost; contact ${creatorContact()} if you did not expect this.`
                    : signedOut
                      ? "You are not signed in here, so this page cannot show your agreement. Sign in, and your dashboard shows whether it is signed. A signature you gave at the signing service is not lost."
                      : noBook
                        ? `You may have signed in with another email address than the one your book is linked to. If not, write to ${creatorContact()}.`
                  : "Thank you — we're confirming your signature with the signing service. This usually takes under a minute; your dashboard shows it as signed once it's recorded."}
              </p>
              {signed && (
                <p className="mt-2 text-base text-gray-700">
                  <a href={`/creator/consents/agreement?product=${encodeURIComponent(signed.signedBook)}`} className="underline text-[#296E50] hover:text-gray-900">
                    Download your signed agreement (PDF)
                  </a>{" "}
                  and keep it. You also find it on your consents page.{recorded && " The signing service also emails you a copy of the signed agreement."}
                </p>
              )}
            </>
          )}
          <BrandButton href={signedOut ? "/creator/signin" : `/creator/dashboard${signed ? `?product=${encodeURIComponent(signed.signedBook)}` : ""}`} className="mt-6 mx-auto">
            {signedOut ? "Sign in" : "Back to your dashboard"}
          </BrandButton>
          <p className="mt-6 border-t border-[#dcc7b4] pt-4 text-left text-sm text-gray-600">
            <b className="text-gray-900">Confidentiality.</b> This agreement contains confidential commercial and financial terms. Please keep it private.
          </p>
        </div>
      </main>
      <BrandFooter>
        <a href="/privacy.html" className="hover:text-gray-700 transition-colors">Privacy Policy</a>
        <a href="/terms.html" className="hover:text-gray-700 transition-colors">Terms of Service</a>
        <span>{creatorContact()}</span>
      </BrandFooter>
    </BrandFrame>
  );
}
