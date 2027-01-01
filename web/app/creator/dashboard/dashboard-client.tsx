"use client";

/**
 * Creator dashboard — client surface (Wave 4).
 *
 * Data arrives fully hydrated from the RSC (profile, review progress, consent
 * states, journey step) — there is no client-side fetching here. Visuals
 * follow the Wave 3.4 system: NEMA bevels, peach highlights, 320/12 paper
 * wobble on press, staggered spring entrance. Icons come from Iconify
 * (Lucide set, registered offline after hydration to keep the main bundle
 * lean per the bundle-size rules). Spacing/typography consume the Astryx
 * neutral theme tokens injected by the dashboard layout.
 */
import { useEffect, useState } from "react";
import { useFormStatus } from "react-dom";
import { AnimatePresence, m, useReducedMotion } from "framer-motion";
import { Icon } from "@iconify/react";
import { BrandFooter, BrandFrame, BrandWordmark } from "../../../src/components/brand/brand";
import { loadLucideIcons } from "../../../src/lib/iconify-lucide";
import JourneyDots from "../../../src/components/journey/journey-dots";
import SignOutButton from "./sign-out-button";
import { startPublisherAgreementAction } from "./actions";

const EASE = [0.16, 1, 0.3, 1] as const;
/* NOTE: `.neu-card` in globals.css carries the same bevel stack; when an
   element animates boxShadow inline (TiltCard), the inline value must include
   the inset pair or the bevel disappears during the animation. */
const WOBBLE = { type: "spring" as const, stiffness: 320, damping: 12 };

function Step3SubmitButton({ children }: { children: React.ReactNode }) {
  const { pending } = useFormStatus();
  return (
    <m.button
      type="submit"
      disabled={pending}
      whileTap={{ scale: 1.01, transition: WOBBLE }}
      className="block w-full text-left disabled:cursor-not-allowed disabled:opacity-60"
    >
      {children}
    </m.button>
  );
}

export interface DashboardClientProps {
  name: string;
  email: string;
  supportEmail: string;
  answersCount: number;
  answersTarget: number;
  /** The book has questions, but none of them points to a page yet, so the review page shows none. */
  questionsWithheld?: boolean;
  hasC1: boolean;
  hasC2: boolean;
  /** The agreement is in force, not only signed. */
  hasC3: boolean;
  agreementNotInForce?: boolean;
  /** The book this dashboard shows. Step 3 sends it. */
  productId: string;
  /** Keeps a creator with several books on this one. */
  scope: string;
  /** Dashboard ?error= param from a failed Step 3 Server Action redirect. */
  actionError?: "credits" | "esign" | "no_product" | "load_failed" | "preparing" | "name_missing" | "other_signer" | "email_missing" | "agreement_missing";
  c2RequiredBanner?: boolean;
}

function actionErrorCopy(
  code: NonNullable<DashboardClientProps["actionError"]>,
  supportEmail: string,
): string {
  switch (code) {
    case "credits":
      return `The signing service is not available just now. Nothing was sent to you. Please try again later, or contact ${supportEmail}.`;
    case "esign":
      return "Something went wrong starting your agreement — please try again.";
    case "no_product":
      return `No product is linked to your account yet — contact ${supportEmail}.`;
    case "preparing":
      return `Your agreement could not be prepared just now — please try again in a few minutes. If it keeps happening, contact ${supportEmail}.`;
    case "agreement_missing":
      return `We are still preparing the agreement for this book, so nothing was sent to you yet — contact ${supportEmail}.`;
    case "name_missing":
      return `No Data Accuracy consent signed by you with your full legal name was found, so your agreement was not sent — contact ${supportEmail}.`;
    case "other_signer":
      return `The agreement has to be signed by the person who confirmed the answers about this book, and that was another person of your account. Please ask them to sign in and open it here. If they cannot, contact ${supportEmail}.`;
    case "email_missing":
      return `Your account has no email address your agreement can be sent to, so it was not sent — contact ${supportEmail}.`;
    case "load_failed":
      return "We could not load your agreement status. Please reload. If it keeps happening, contact support.";
  }
}

const STEP_TITLES = ["Check your book", "Confirm and approve", "Sign your agreement"];

interface StepCard {
  num: string;
  title: string;
  desc: string;
  href: string;
  status: string;
  done: boolean;
  icon: string;
  cta: string;
}

export default function DashboardClient({
  name,
  email,
  supportEmail,
  answersCount,
  answersTarget,
  questionsWithheld = false,
  hasC1,
  hasC2,
  hasC3,
  agreementNotInForce,
  productId,
  scope,
  actionError,
  c2RequiredBanner,
}: DashboardClientProps) {
  const [iconsReady, setIconsReady] = useState(false);
  const reduced = useReducedMotion();

  // Lucide set loads in an async chunk — keeps ~1MB of icon data out of the
  // main bundle (bundle-* rules); icons resolve right after hydration.
  useEffect(() => {
    let mounted = true;
    void loadLucideIcons().then(() => {
      if (mounted) setIconsReady(true);
    });
    return () => {
      mounted = false;
    };
  }, []);

  const step1Done = answersTarget > 0 && answersCount >= answersTarget; // 0 of 0 = nothing assigned, not done
  // Nothing to do yet: no book is linked, or none of its questions points to a page so far.
  const waiting = !productId ? "We are preparing your book" : questionsWithheld ? "We are checking the questions about your book" : null;
  const step1Status =
    step1Done
      ? `Done (${answersCount} of ${answersTarget} answered)`
      : answersTarget > 0
        ? `${answersCount} of ${answersTarget} answered`
        : waiting ? "Not ready yet" : "No questions yet";
  const step2Done = hasC1 && hasC2;
  const step3Done = hasC3;
  // The launch check also asks for the approval of the current release, so the agreement alone is not enough.
  // Names only what the creator has signed. Whether the book may be sold is decided by the launch gate, which checks more than this.
  const allSigned = step2Done && step3Done;

  // The server refuses the first consent and the agreement while a question is open, and an agreement without both consents, so the page does not offer
  // them before. While we are still preparing, there is no text to sign either. What the creator has already begun stays open.
  const questionsOpen = waiting !== null || (answersTarget > 0 && !step1Done);
  const isLocked = (idx: number): boolean =>
    (idx === 2 && !step3Done && !agreementNotInForce && (!step2Done || questionsOpen)) || (idx === 1 && questionsOpen && !hasC1 && !hasC2);
  const steps: StepCard[] = [
    {
      num: "Step 1",
      title: STEP_TITLES[0],
      desc: "We ask a few questions about the quotes, facts and figures in your book. You can stop at any time and go on later.",
      href: `/creator/review${scope}`,
      status: step1Status,
      done: step1Done,
      icon: "lucide:book-open",
      cta: answersTarget === 0 ? "Open this page →" : step1Done ? (hasC1 ? "Open this page →" : "Look at or change my answers →") : answersCount > 0 ? "Go on with the questions →" : "Start with the questions →",
    },
    {
      num: "Step 2",
      title: STEP_TITLES[1],
      desc: "Confirm that your answers are right. Then read the finished book and approve it for release.",
      href: `/creator/consents${scope}`,
      status: step2Done ? "Done" : hasC1 || hasC2 ? "1 of 2 signed" : isLocked(1) ? "Opens after step 1" : "2 short texts to sign",
      done: step2Done,
      icon: hasC2 ? "lucide:check-circle" : "lucide:lock",
      cta: step2Done ? "Read them again →" : "Read and sign →",
    },
    {
      num: "Step 3",
      title: STEP_TITLES[2],
      desc: agreementNotInForce
        ? "Your signature is recorded, but this agreement is not in force yet. Please read what to do before you sign again."
        : "Read and sign the Creator Publishing Agreement. It opens at Firma, our signing service, and you get a copy by email.",
      href: `/creator/consents${scope}`,
      status: step3Done ? "Done" : agreementNotInForce ? "Signed, not in force yet" : !step2Done ? "Opens after step 2" : questionsOpen ? "Opens after step 1" : "Ready to sign",
      done: step3Done,
      icon: hasC3 ? "lucide:check-circle" : "lucide:file-signature",
      cta: step3Done ? "Agreement signed ✓" : agreementNotInForce ? "See what to do →" : "Read and sign the agreement →",
    },
  ];
  // One clear next step: the first one that is open. The others stay readable, without a button of their own.
  // A book without questions has nothing to do in step 1.
  const nextIdx = steps.findIndex((step, idx) => !step.done && !isLocked(idx) && !(idx === 0 && answersTarget === 0));
  const onlyWaiting = waiting !== null && nextIdx === -1 && !allSigned;
  const placeIdx = (onlyWaiting ? 0 : nextIdx === -1 ? 2 : nextIdx) as 0 | 1 | 2;
  const statusText = onlyWaiting
    ? `${waiting}. There is nothing for you to do yet`
    : `${allSigned ? "Consents and Agreement Signed" : ""}${allSigned && nextIdx !== -1 ? ". " : ""}${nextIdx === -1 ? ": nothing left for you to do" : `Your next step: ${STEP_TITLES[placeIdx]}`}`;

  return (
    <BrandFrame outerClassName="justify-between">
      <header className="flex items-center justify-between">
        <BrandWordmark href="/" label="ExpanPress home" />
      </header>

      <main className="mx-auto w-full max-w-[680px]">
        {c2RequiredBanner && (
          <p
            className="mb-4 rounded-2xl border border-[#dcc7b4] bg-[#fff2e4]/60 p-4 text-sm font-medium text-[#8A4B2D]"
            role="alert"
          >
            {waiting ? `${waiting}. After that you can sign the agreement.` : `Please finish ${questionsOpen ? "steps 1 and 2" : "step 2"} first. After that you can sign the agreement.`}
          </p>
        )}

        <m.p
          initial={{ opacity: 0, y: 24 }}
          animate={{ opacity: 1, y: 0, transition: { duration: 0.5, ease: EASE } }}
          className="mb-2 text-[11px] sm:text-xs font-mono font-medium uppercase tracking-[0.16em] text-gray-600"
        >
          Creator Portal
        </m.p>
        <m.h1
          initial={{ opacity: 0, y: 28 }}
          animate={{ opacity: 1, y: 0, transition: { duration: 0.5, ease: EASE, delay: 0.06 } }}
          className="text-3xl sm:text-4xl font-bold leading-[1.15] tracking-tight text-gray-900"
        >
          Your creator dashboard
        </m.h1>

        {/* Publication status badge */}
        <m.div
          initial={{ opacity: 0, y: 28 }}
          animate={{ opacity: 1, y: 0, transition: { duration: 0.5, ease: EASE, delay: 0.12 } }}
          className="mt-5 mb-6 inline-flex items-center gap-2 rounded-full border border-[#dcc7b4] bg-white/80 px-3.5 py-1.5 text-xs font-semibold text-gray-700"
          role="status"
        >
          <m.span
            aria-hidden
            className="h-2 w-2 rounded-full"
            style={{ background: allSigned ? "#2E7D5B" : "#E8622C" }}
            animate={{ scale: [1, 1.3, 1], opacity: [1, 0.7, 1] }}
            transition={{ duration: 2.2, repeat: Infinity, ease: "easeInOut" }}
          />
          <span>{statusText}</span>
        </m.div>

        {/* Account card */}
        <m.section
          initial={{ opacity: 0, y: 32 }}
          animate={{ opacity: 1, y: 0, transition: { duration: 0.5, ease: EASE, delay: 0.18 } }}
          className="neu-card mb-5 rounded-[32px] p-6"
          aria-label="Account"
        >
          <p className="text-base text-gray-900">
            Signed in as <b className="font-semibold">{name}</b>
          </p>
          <p className="mt-1 mb-4 text-sm text-gray-600">{email}</p>
          <SignOutButton iconsReady={iconsReady} />
        </m.section>

        {/* Journey tracker — the creator's live status bar (Wave 4) */}
        <m.section
          initial={{ opacity: 0, y: 32 }}
          animate={{ opacity: 1, y: 0, transition: { duration: 0.5, ease: EASE, delay: 0.24 } }}
          className="neu-card mb-7 rounded-[32px] p-6"
          aria-label="Your journey"
        >
          <div className="flex items-center justify-between gap-4">
            <div>
              <p className="text-[11px] font-mono font-bold uppercase tracking-[0.12em] text-[#b3401e]">Your journey</p>
              <p className="mt-0.5 text-sm font-medium text-gray-700">
                Step {placeIdx + 1} of 3: {STEP_TITLES[placeIdx]}
              </p>
            </div>
            <JourneyDots active={placeIdx} reduced={Boolean(reduced)} className="shrink-0" />
          </div>
        </m.section>

        <m.h2
          initial={{ opacity: 0 }}
          animate={{ opacity: 1, transition: { duration: 0.4, ease: EASE, delay: 0.3 } }}
          className="mb-4 mt-7 text-xl sm:text-2xl font-bold tracking-tight text-gray-900"
        >
          Three steps to your published book
        </m.h2>

        {/* Staggered spring entrance for the step cards (Wave 4 mandate).
            Pending Step 3 (Wave 6) renders as a Server-Action form — the card
            is the submit button (320/12 paper wobble on press); the consents
            page stays reachable as a secondary "review documents" link, since
            a link cannot live inside a button. */}
        {actionError && (
          <m.p
            initial={{ opacity: 0, y: 12 }}
            animate={{ opacity: 1, y: 0, transition: { duration: 0.4, ease: EASE } }}
            className="mb-3.5 rounded-2xl border border-[#dcc7b4] bg-[#fff2e4]/60 p-4 text-sm font-medium text-[#8A4B2D]"
            role="alert"
          >
            {actionErrorCopy(actionError, supportEmail)}
          </m.p>
        )}
        <AnimatePresence>
          {steps.map((step, idx) => {
            const locked = isLocked(idx);
            const body = (
              <>
                <div className="mb-2.5 flex items-center justify-between">
                  <span className="text-[11px] font-mono font-bold uppercase tracking-[0.12em] text-[#b3401e]">
                    {step.num}
                  </span>
                  <span
                    className="inline-flex items-center gap-1.5 text-sm font-semibold"
                    style={{ color: step.done ? "#2E7D5B" : "#4b5563" }}
                  >
                    {iconsReady && (
                      <Icon icon={step.done ? "lucide:check-circle" : step.icon} width={14} height={14} aria-hidden />
                    )}
                    {step.status}
                  </span>
                </div>
                <p className="text-lg font-bold text-gray-900">{step.title}</p>
                <p className="mt-1 text-base leading-relaxed text-gray-700">{step.desc}</p>
                {locked ? null : idx === nextIdx ? (
                  <p data-next-step className="mt-4 inline-flex min-h-12 items-center rounded-full bg-[#2A2A2A] px-6 py-3 text-base font-semibold text-white">
                    {step.cta}
                  </p>
                ) : (
                  <p className="mt-2.5 inline-flex items-center gap-1 text-base font-semibold text-[#296E50]">{step.cta}</p>
                )}
              </>
            );

            // One click here sends a new contract. After a signature that is not in force, the consents page explains first.
            if (idx === 2 && !step.done && !agreementNotInForce && !locked) {
              return (
                <m.form
                  key={step.num}
                  action={startPublisherAgreementAction}
                  initial={{ opacity: 0, y: 40, scale: 0.97 }}
                  animate={{ opacity: 1, y: 0, scale: 1 }}
                  exit={{ opacity: 0 }}
                  transition={{ duration: 0.5, ease: EASE, delay: 0.34 + idx * 0.09 }}
                  className="neu-card mb-4 block rounded-[32px] p-6 transition-shadow hover:shadow-[0_4px_12px_rgba(43,37,32,0.05)]"
                >
                  <input type="hidden" name="productId" value={productId} />
                  <Step3SubmitButton>{body}</Step3SubmitButton>
                </m.form>
              );
            }

            return (
              <m.a
                key={step.num}
                href={(step.done && idx === 2) || locked ? undefined : step.href}
                initial={{ opacity: 0, y: 40, scale: 0.97 }}
                animate={{ opacity: 1, y: 0, scale: 1 }}
                exit={{ opacity: 0 }}
                transition={{ duration: 0.5, ease: EASE, delay: 0.34 + idx * 0.09 }}
                whileTap={{ scale: 1.01, transition: WOBBLE }}
                aria-disabled={(step.done && idx === 2) || locked}
                className={`neu-card mb-4 block rounded-[32px] p-6 no-underline text-inherit transition-shadow ${
                  step.done ? "hover:shadow-none" : "hover:shadow-[0_4px_12px_rgba(43,37,32,0.05)]"
                } ${(step.done && idx === 2) || locked ? "cursor-default" : ""}`}
              >
                {body}
              </m.a>
            );
          })}
        </AnimatePresence>
      </main>

      <BrandFooter>
        <a href="/privacy.html" className="hover:text-gray-700 transition-colors">Privacy Policy</a>
        <a href="/terms.html" className="hover:text-gray-700 transition-colors">Terms of Service</a>
        <a href={`mailto:${supportEmail}`} className="hover:text-gray-700 transition-colors">{supportEmail}</a>
      </BrandFooter>
    </BrandFrame>
  );
}
