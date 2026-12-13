"use client";

/**
 * Consent cards client (Wave 6.1). C1/C2 sign through the signConsentAction
 * Server Action (ssr session, RLS RPC); the C3 publisher agreement reuses
 * startPublisherAgreementAction from the dashboard (single source — it
 * creates the Firma envelope and redirects to the signing flow). The
 * "Back to Dashboard" nav is a Next <Link> with a soft Framer Motion hover.
 */
import { useActionState, useEffect } from "react";
import { useFormStatus } from "react-dom";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { AnimatePresence, m } from "framer-motion";
import { signConsentAction, type ConsentFormState } from "./actions";
import { startPublisherAgreementAction } from "../dashboard/actions";

const EASE = [0.16, 1, 0.3, 1] as const;
const EMPTY: ConsentFormState = {};

export interface ConsentCardsProps {
  bookTitle: string;
  /** The book these consents bind to (sent as the hidden productId field, audit C-01). */
  productId: string;
  /** "" for a single-book creator, or "?product=<id>" so the back link keeps the chosen book. */
  scopeQuery: string;
  hasC1: boolean;
  hasC2: boolean;
  hasC3: boolean;
}


function LegalIncorporationClause() {
  return (
    <>
      This agreement incorporates by reference the ExpanPress Terms of Service and Privacy Policy available at{" "}
      <a href="/terms.html" target="_blank" rel="noopener noreferrer" className="underline text-[#296E50] hover:text-[#2B2520]">
        expanpress.com/terms.html
        <span className="sr-only"> (opens in a new tab)</span>
      </a>{" "}
      and{" "}
      <a href="/privacy.html" target="_blank" rel="noopener noreferrer" className="underline text-[#296E50] hover:text-[#2B2520]">
        expanpress.com/privacy.html
        <span className="sr-only"> (opens in a new tab)</span>
      </a>
      .
    </>
  );
}

/** Submit button that disables itself while its form's action is pending (resets on error). */
function SubmitButton({ idle, busy, className }: { idle: string; busy: string; className: string }) {
  const { pending } = useFormStatus();
  return (
    <m.button
      type="submit"
      disabled={pending}
      whileTap={{ scale: 1.015, transition: { type: "spring", stiffness: 320, damping: 12 } }}
      className={`min-h-11 rounded-[10px] bg-[#2B2520] px-6 text-[length:var(--font-size-sm)] font-semibold text-[#FAF7F2] transition-colors hover:bg-[#3d352d] disabled:cursor-not-allowed ${className}`}
    >
      {pending ? busy : idle}
    </m.button>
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
  productId,
}: {
  kindValue: string;
  label: string;
  heading: string;
  legal: React.ReactNode;
  done: boolean;
  state: ConsentFormState;
  formAction: (fd: FormData) => void;
  productId: string;
}) {
  return (
    <m.section
      initial={{ opacity: 0, y: 32 }}
      // Completed cards stay at full opacity: dimming the whole card (was 0.85) pulled the
      // AA text tokens back under 4.5:1. The "Signed" badge carries the completed state.
      animate={{ opacity: 1, y: 0, transition: { duration: 0.5, ease: EASE } }}
      className="neu-card mb-5 rounded-[14px] p-(--space-5)"
      aria-label={heading}
    >
      <div className="mb-2 flex items-center justify-between gap-2">
        <span className="text-[length:var(--font-size-2xs)] font-bold uppercase tracking-[0.08em] text-[#B3401E]">{label}</span>
        {done && (
          <span className="text-[length:var(--font-size-2xs)] font-bold uppercase tracking-[0.08em] text-[#296E50]">Signed ✓</span>
        )}
      </div>
      <h2 className="font-sans text-[length:var(--text-heading-3-size)] font-bold text-[#2B2520]">{heading}</h2>
      <p className="mt-1.5 text-[length:var(--font-size-base)] leading-relaxed text-[#4A4136]">{legal}</p>

      {done ? (
        <p className="mt-3 text-[length:var(--font-size-sm)] font-medium text-[#296E50]">Consent recorded — thank you.</p>
      ) : (
        <form action={formAction} className="mt-3">
          <input type="hidden" name="kind" value={kindValue} />
          <input type="hidden" name="productId" value={productId} />
          <label htmlFor={`typedName-${kindValue}`} className="block text-[length:var(--font-size-sm)] font-semibold text-[#2B2520]">
            Type your full legal name to sign
          </label>
          <input
            id={`typedName-${kindValue}`}
            name="typedName"
            type="text"
            required
            placeholder="e.g. [First Last]"
            className="mt-2 w-full rounded-lg border border-[#EADFD1] bg-[#FFFDF9] p-3 text-[length:var(--font-size-base)] text-[#2B2520] outline-none focus:border-[#E8622C] focus-visible:ring-2 focus-visible:ring-[#B3401E] focus-visible:ring-offset-2 focus-visible:ring-offset-[#FFFDF9]"
          />
          {state.error && (
            <p className="mt-2 text-[length:var(--font-size-sm)] font-medium text-[#B3401E]" role="alert">
              {state.error}
            </p>
          )}
          <SubmitButton idle={`Sign ${label}`} busy="Recording…" className="mt-3 disabled:opacity-50" />
        </form>
      )}
    </m.section>
  );
}

export default function ConsentCards({ bookTitle, productId, scopeQuery, hasC1, hasC2, hasC3 }: ConsentCardsProps) {
  const router = useRouter();
  const [c1State, c1Action] = useActionState(signConsentAction, EMPTY);
  const [c2State, c2Action] = useActionState(signConsentAction, EMPTY);

  useEffect(() => {
    if (c1State.ok || c2State.ok) {
      router.refresh();
    }
  }, [c1State.ok, c2State.ok, router]);

  const c1Done = hasC1;
  const c2Done = hasC2;
  const allLegal = c1Done && c2Done;


  return (
    <div className="mx-auto max-w-[680px] px-5 pb-16 pt-10">
      <p className="mb-1 text-[length:var(--font-size-xs)] font-semibold uppercase tracking-[0.14em] text-[#B3401E]">Creator Portal</p>
      <h1 className="font-sans text-[length:var(--text-heading-1-size)] font-bold leading-[1.15] text-[#2B2520]">Final consents</h1>
      <p className="mt-1 mb-6 text-[length:var(--font-size-base)] text-[#6E5F53]">
        Review and sign the final approvals to publish <b className="font-semibold">{bookTitle}</b>.
      </p>

      <ConsentFormCard
        kindValue="C1_data_accuracy"
        label="Data Accuracy"
        heading="Data accuracy (C1)"
        legal={
          <>
            I confirm that my answers to the review questions are true and accurate to the best of my knowledge.{" "}
            <LegalIncorporationClause />
          </>
        }
        done={!!c1Done}
        state={c1State}
        formAction={c1Action}
        productId={productId}
      />

      <ConsentFormCard
        kindValue="C2_release_approval"
        label="Release Approval"
        heading="Release approval (C2)"
        legal={
          <>
            I approve the release of the final PDF for publication.{" "}
            <LegalIncorporationClause />
          </>
        }
        done={!!c2Done}
        state={c2State}
        formAction={c2Action}
        productId={productId}
      />

      <AnimatePresence>
        {allLegal && (
          <m.section
            key="c3"
            initial={{ opacity: 0, y: 32 }}
            animate={{ opacity: 1, y: 0, transition: { duration: 0.5, ease: EASE, delay: 0.1 } }}
            className="neu-card mb-5 rounded-[14px] p-(--space-5)"
            aria-label="Revenue split agreement"
          >
            <span className="text-[length:var(--font-size-2xs)] font-bold uppercase tracking-[0.08em] text-[#B3401E]">3. Revenue Split Agreement</span>
            <h2 className="mt-2 font-sans text-[length:var(--text-heading-3-size)] font-bold text-[#2B2520]">Publisher agreement (C3)</h2>
            {hasC3 ? (
              <p className="mt-3 text-[length:var(--font-size-base)] font-medium text-[#296E50]">Agreement executed ✓ — your book is cleared for release.</p>
            ) : (
              <>
                <p className="mt-1.5 text-[length:var(--font-size-base)] leading-relaxed text-[#4A4136]">
                  Sign the revenue split agreement electronically with our e-signature provider, Firma.{" "}
                  <LegalIncorporationClause />
                </p>
                <form
                  action={startPublisherAgreementAction}
                  className="mt-3"
                >
                  <input type="hidden" name="productId" value={productId} />
                  <SubmitButton idle="Open the agreement →" busy="Opening agreement…" className="disabled:opacity-60" />
                </form>
              </>
            )}
          </m.section>
        )}
      </AnimatePresence>

      <m.div initial={{ opacity: 0 }} animate={{ opacity: 1, transition: { duration: 0.4, ease: EASE, delay: 0.2 } }} className="mt-7">
        <m.div whileHover={{ y: -2, transition: { duration: 0.2, ease: "easeOut" } }} className="inline-block">
          <Link
            href={`/creator/dashboard${scopeQuery}`}
            className="inline-flex min-h-11 items-center gap-2 rounded-[10px] border border-[#EADFD1] bg-[#FFFDF9] px-5 text-[length:var(--font-size-sm)] font-semibold text-[#6E5F53] no-underline shadow-[0_1px_3px_rgba(43,37,32,0.04)] transition-colors hover:bg-[#F3ECDF] hover:text-[#2B2520]"
          >
            ← Back to dashboard
          </Link>
        </m.div>
      </m.div>
    </div>
  );
}
