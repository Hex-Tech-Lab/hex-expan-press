"use client";

/**
 * Consent cards client (Wave 6.1, unified with BrandFrame/BrandButton/BrandField).
 * C1/C2 sign through the signConsentAction Server Action (ssr session, RLS RPC);
 * the C3 publisher agreement reuses startPublisherAgreementAction from the dashboard.
 */
import { useActionState } from "react";
import { useFormStatus } from "react-dom";
import { AnimatePresence, m } from "framer-motion";
import { BrandButton, BrandField, BrandFooter, BrandFrame, BrandWordmark } from "../../../src/components/brand/brand";
import { signConsentAction, type ConsentFormState } from "./actions";
import { startPublisherAgreementAction } from "../dashboard/actions";

const EASE = [0.16, 1, 0.3, 1] as const;
const EMPTY: ConsentFormState = {};
/** The version of the texts of C1 and C2 in this file. The forms send it, so a signature is stored only for the words the creator read. */
const WORDING_VERSION = "v1.4";

export interface ConsentCardsProps {
  /** The book these consents are for. The forms send it. */
  productId: string;
  /** Keeps a creator with several books on this one. */
  scope: string;
  bookTitle: string;
  /** The file C2 approves, with a link to it when one could be made. Null while there is nothing to approve. */
  release: { sha256: string; fileName: string; url: string | null } | null;
  hasC1: boolean;
  /** The creator signed C1 and answered another question after that, so C1 is asked for again. */
  laterAnswers?: boolean;
  /** Questions without an answer. The database takes C1 only when there is none. */
  openQuestions?: number;
  /** The book has questions, but we still check them, so there is nothing to confirm yet. */
  questionsWithheld?: boolean;
  hasC2: boolean;
  /** The agreement is in force, not only signed. */
  hasC3: boolean;
  agreementNotInForce?: boolean;
  supportEmail?: string;
  /** Where a creator reports an answer that stops being true. Part of the text of C1. */
  legalEmail: string;
}

function LegalIncorporationClause() {
  return (
    <>
      The ExpanPress Terms of Service (for your use of this portal) and Privacy Policy also apply. If they differ from your signed agreement, the agreement comes first:{" "}
      <a href="/terms.html" target="_blank" rel="noopener noreferrer" className="underline text-[#296E50] hover:text-gray-900">
        expanpress.com/terms.html
        <span className="sr-only"> (opens in a new tab)</span>
      </a>{" "}
      and{" "}
      <a href="/privacy.html" target="_blank" rel="noopener noreferrer" className="underline text-[#296E50] hover:text-gray-900">
        expanpress.com/privacy.html
        <span className="sr-only"> (opens in a new tab)</span>
      </a>
      .
    </>
  );
}

/** Submit button that disables itself while its form's action is pending (resets on error). */
function SubmitButton({ idle, busy, className = "" }: { idle: string; busy: string; className?: string }) {
  const { pending } = useFormStatus();
  return (
    <BrandButton type="submit" disabled={pending} className={`min-h-11 ${className}`.trim()}>
      {pending ? busy : idle}
    </BrandButton>
  );
}

function ConsentFormCard({
  kindValue,
  label,
  heading,
  legal,
  done,
  state,
  formAction,
  notReady,
  afterwards,
  productId,
  children,
}: {
  kindValue: string;
  label: string;
  heading: string;
  legal: React.ReactNode;
  done: boolean;
  state: ConsentFormState;
  formAction: (fd: FormData) => void;
  /** Shown in place of the form while there is nothing to sign. */
  notReady?: React.ReactNode;
  /** Shown under a consent that is recorded, when something came up after it. */
  afterwards?: React.ReactNode;
  productId: string;
  /** Extra fields of the form. */
  children?: React.ReactNode;
}) {
  return (
    <m.section
      initial={{ opacity: 0, y: 32 }}
      animate={{ opacity: 1, y: 0, transition: { duration: 0.5, ease: EASE } }}
      className="neu-card mb-5 rounded-[32px] p-6 sm:p-8"
      aria-label={heading}
    >
      <div className="mb-2 flex items-center justify-between gap-2">
        <span className="text-[11px] font-mono font-bold uppercase tracking-[0.12em] text-[#b3401e]">{label}</span>
        {done && (
          <span className="text-[11px] font-mono font-bold uppercase tracking-[0.12em] text-[#296E50]">Signed ✓</span>
        )}
      </div>
      <h2 className="text-lg font-bold text-gray-900">{heading}</h2>
      <p className="mt-1.5 text-sm sm:text-base leading-relaxed text-gray-700">{legal}</p>

      {done ? (
        <>
          <p className="mt-3 text-sm font-medium text-[#296E50]">Consent recorded — thank you.</p>
          {afterwards && <p className="mt-2 text-sm font-medium text-[#8A4B2D]" role="status">{afterwards}</p>}
        </>
      ) : notReady ? (
        <p className="mt-3 text-sm font-medium text-[#8A4B2D]" role="status">{notReady}</p>
      ) : (
        <form action={formAction} className="mt-4">
          <input type="hidden" name="kind" value={kindValue} />
          <input type="hidden" name="productId" value={productId} />
          <input type="hidden" name="textVersion" value={WORDING_VERSION} />
          {children}
          <label htmlFor={`typedName-${kindValue}`} className="block text-sm font-semibold text-gray-900">
            Type your full legal name to sign
          </label>
          <BrandField
            id={`typedName-${kindValue}`}
            name="typedName"
            type="text"
            required
            placeholder="Full legal name"
            className="mt-2"
          />
          {state.error && (
            <p className="mt-2 text-sm font-medium text-[#b3401e]" role="alert">
              {state.error}
            </p>
          )}
          <SubmitButton idle={`Sign ${label}`} busy="Recording…" className="mt-4" />
        </form>
      )}
    </m.section>
  );
}

export default function ConsentCards({ productId, scope, bookTitle, release, hasC1, laterAnswers = false, openQuestions = 0, questionsWithheld = false, hasC2, hasC3, agreementNotInForce, supportEmail, legalEmail }: ConsentCardsProps) {
  // The action revalidates this page, so its answer brings the new state. A second reload here made Firefox undo a click on a link.
  const [c1State, c1Action] = useActionState(signConsentAction, EMPTY);
  const [c2State, c2Action] = useActionState(signConsentAction, EMPTY);

  const openText = questionsWithheld ? (
    "We are still checking the questions about your book. There is nothing to confirm yet."
  ) : openQuestions > 0 ? (
    <>
      Please answer all questions about your book first ({openQuestions} still open).{" "}
      <a href={`/creator/review${scope}`} className="underline text-[#296E50] hover:text-gray-900">
        Go to the questions
      </a>
    </>
  ) : undefined;
  // The agreement is offered when the server would send it. A signed one stays on the page when a question or an answer came after it.
  const showsAgreement = hasC2 && (hasC3 ? hasC1 || laterAnswers : hasC1 && !openText);

  return (
    <BrandFrame outerClassName="justify-between">
      <header className="flex items-center justify-between">
        <BrandWordmark href="/creator/dashboard" label="Creator dashboard" />
      </header>

      <main className="mx-auto w-full max-w-[680px]">
        <p className="mb-2 text-[11px] sm:text-xs font-mono font-medium uppercase tracking-[0.16em] text-gray-600">
          Creator Portal
        </p>
        <h1 className="text-3xl sm:text-4xl font-bold leading-[1.15] tracking-tight text-gray-900">Final consents</h1>
        <p className="mt-2 mb-6 text-base text-gray-700">
          Review and sign the final approvals to publish <b className="font-semibold">{bookTitle}</b>.
        </p>

        <ConsentFormCard
          kindValue="C1_data_accuracy"
          label="Data Accuracy"
          heading="Data accuracy"
          legal={
            <>
              My answers to the review questions are true and accurate to the best of my knowledge, and I will inform ExpanPress
              promptly, by email to{" "}
              <a href={`mailto:${legalEmail}`} className="underline text-[#296E50] hover:text-gray-900">
                {legalEmail}
              </a>
              , if any of them stops being true.{" "}
              <LegalIncorporationClause />
            </>
          }
          done={!!hasC1}
          state={c1State}
          formAction={c1Action}
          productId={productId}
          notReady={openText}
          afterwards={openText}
        >
          {laterAnswers && (
            <p className="mb-4 text-sm font-medium text-[#8A4B2D]" role="status">
              A question was answered after this was signed. Please sign it once more, so that it covers all answers.
            </p>
          )}
        </ConsentFormCard>

        <ConsentFormCard
          kindValue="C2_release_approval"
          label="Release Approval"
          heading="Release approval"
          legal={
            <>
              I have had the chance to review the final Work, including the figures and data in it and the points flagged for my
              confirmation. I confirm that the content drawn from my Material is accurate, and I approve the Work for release.
              ExpanPress alone decides the title, cover, design, product description, language and price.{" "}
              <LegalIncorporationClause />
              {release && (
                <span className="mt-3 block rounded-2xl border border-[#dcc7b4] bg-[#fff2e4]/60 p-3 text-sm">
                  <span className="block font-semibold text-gray-900 break-words">{release.fileName}</span>
                  <span className="block text-gray-700">
                    Proof code of the file (for our records): <span className="font-mono text-xs break-all">{release.sha256}</span>
                  </span>
                  {release.url && (
                    <a href={release.url} target="_blank" rel="noopener noreferrer" className="mt-1 inline-block underline text-[#296E50] hover:text-gray-900">
                      Read this file
                      <span className="sr-only"> (opens in a new tab)</span>
                    </a>
                  )}
                  {release.url && <span className="block text-gray-700">The link works for a limited time. If the file does not open, reload this page first.</span>}
                </span>
              )}
            </>
          }
          done={!!hasC2}
          state={c2State}
          formAction={c2Action}
          productId={productId}
          notReady={
            !release
              ? "Your final release file isn't ready to approve yet — check back here when it is ready."
              : !release.url
                ? "Your release file can't be opened right now, so there is nothing to sign yet. Please reload this page in a few minutes."
                : undefined
          }
        >
          {release && <input type="hidden" name="releaseSha256" value={release.sha256} />}
        </ConsentFormCard>

        {/* Outside the C1 and C2 condition: the dashboard sends the creator here for this text, also when a new release reopened C2. */}
        {agreementNotInForce && (
          <p className="mb-5 text-base font-medium text-[#8A4B2D]" role="status">
            Your publishing agreement is signed, but it is not in force yet, so your book is not cleared for release. Please contact
            support{supportEmail ? ` (${supportEmail})` : ""} before you sign again.
          </p>
        )}

        {/* Also outside: a signed agreement stays the creator's own, whatever is asked for again later. */}
        {(hasC3 || agreementNotInForce) && (
          <p className="mb-5 text-base text-gray-700">
            <a href={`/creator/consents/agreement${scope}`} className="underline text-[#296E50] hover:text-gray-900">
              Download your signed agreement (PDF)
            </a>
          </p>
        )}

        <AnimatePresence>
          {showsAgreement && (
            <m.section
              key="c3"
              initial={{ opacity: 0, y: 32 }}
              animate={{ opacity: 1, y: 0, transition: { duration: 0.5, ease: EASE, delay: 0.1 } }}
              className="neu-card mb-5 rounded-[32px] p-6 sm:p-8"
              aria-label="Publishing agreement"
            >
              <span className="text-[11px] font-mono font-bold uppercase tracking-[0.12em] text-[#b3401e]">
                3. Creator Publishing Agreement
              </span>
              <h2 className="mt-2 text-lg font-bold text-gray-900">Publishing agreement</h2>
              {hasC3 ? (
                <p className="mt-3 text-base font-medium text-[#296E50]">
                  Agreement executed ✓.{hasC1 && !openText ? " Your consents and your agreement are complete." : ""}
                </p>
              ) : (
                <>
                  <p className="mt-1.5 text-sm sm:text-base leading-relaxed text-gray-700">
                    Sign the Creator Publishing Agreement for this book electronically with our e-signature provider, Firma.{" "}
                    <LegalIncorporationClause />
                  </p>
                  <p className="mt-2 text-sm sm:text-base leading-relaxed text-gray-700">
                    You can stop at any time: close the Firma page and open the agreement again from here.
                  </p>
                  <form action={startPublisherAgreementAction} className="mt-4">
                    <input type="hidden" name="productId" value={productId} />
                    <SubmitButton idle="Open the agreement →" busy="Opening agreement…" />
                  </form>
                </>
              )}
            </m.section>
          )}
        </AnimatePresence>

        <m.div initial={{ opacity: 0 }} animate={{ opacity: 1, transition: { duration: 0.4, ease: EASE, delay: 0.2 } }} className="mt-7">
          <BrandButton variant="secondary" href={`/creator/dashboard${scope}`} className="min-h-11 px-5 py-2.5">
            ← Back to dashboard
          </BrandButton>
        </m.div>
      </main>

      <BrandFooter>
        <a href="/privacy.html" className="hover:text-gray-700 transition-colors">Privacy Policy</a>
        <a href="/terms.html" className="hover:text-gray-700 transition-colors">Terms of Service</a>
        {supportEmail ? <span>{supportEmail}</span> : null}
      </BrandFooter>
    </BrandFrame>
  );
}
