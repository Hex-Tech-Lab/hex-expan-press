"use client";

/**
 * Manuscript review client (Wave 6.1) — ports the legacy static reader's
 * flow into the React lifecycle: item-by-item stepper over RLS-fetched
 * review items, answers persisted through the submitReviewAnswerAction
 * Server Action (RLS identity), and a PDF.js page-flip viewer driven by a
 * server-minted signed URL. PDF.js + its worker load lazily inside
 * useEffect so nothing blocks first paint; the worker is served locally
 * from /pdfjs (no CDN dependency on the review funnel).
 *
 * Visuals follow the Astryx system: cream canvas (#FAF7F2), charcoal
 * containers (neu-card), peach accents, sans-serif headings (font-sans).
 */
import { useEffect, useEffectEvent, useRef, useState } from "react";
import * as Sentry from "@sentry/nextjs";
import { m, useReducedMotion } from "framer-motion";
import { BrandButton, BrandFooter, BrandFrame, BrandWordmark } from "../../../src/components/brand/brand";
import { submitReviewAnswerAction } from "./actions";
import type { ReviewItemView } from "./page";
import { viewerPageFor } from "../../../src/lib/review-anchor";
import { ANSWER_MAX_CHARS } from "../../../src/lib/review-answer-limit";
import { useHydrated } from "../../../src/lib/use-hydrated";

const EASE = [0.16, 1, 0.3, 1] as const;

interface SavedAnswer {
  choice: string | null;
  freeText: string | null;
}

export interface ReviewClientProps {
  items: ReviewItemView[];
  saved: Record<string, SavedAnswer>;
  pdfUrl: string | null;
  /** The product has a review PDF, but its link could not be made just now. */
  pdfFailed: boolean;
  bookTitle: string;
  /** Ids of the questions whose answer the creator has signed for: not changed here any more. "unknown" when that could not be read. */
  confirmed: string[] | "unknown";
  /** The creator has signed that the answers are right. An answer that is not in `confirmed` then came later. */
  hasSigned?: boolean;
  /** Keeps a creator with several books on this one. */
  scope: string;
  supportEmail?: string;
}

type PdfDoc = {
  numPages: number;
  getPage(n: number): Promise<PdfPage>;
};
type PdfPage = {
  getViewport(opts: { scale: number }): { width: number; height: number };
  render(opts: { canvasContext: CanvasRenderingContext2D; viewport: { width: number; height: number } }): {
    promise: Promise<void>;
    cancel(): void;
  };
  getTextContent(): Promise<{ items: { str?: string }[] }>;
};

/** In words a creator knows. A kind that is not listed is ours alone and is not shown. */
const KIND_LABEL: Record<string, string> = {
  contradiction: "Two places disagree",
  confirm: "Please confirm",
  source: "Source needed",
  premise: "Please check",
};

/** Reports a fault in the creator's browser. Only the error's name: a message of the PDF reader holds the signed address of the book. */
function reportReviewFault(step: "pdf_load" | "page_render" | "page_text" | "answer_save", err: unknown): void {
  const name = err instanceof Error ? err.name : "unknown";
  console.error(`[review] ${step} failed:`, name);
  Sentry.captureException(new Error(`review ${step} failed: ${name}`), { tags: { surface: "review", step } });
}

export default function ReviewClient({ items, saved, pdfUrl, pdfFailed, confirmed, hasSigned = false, bookTitle, scope, supportEmail }: ReviewClientProps) {
  const reduced = useReducedMotion();
  const hydrated = useHydrated();

  const firstOpen = items.findIndex((it) => !saved[it.id]);
  const [index, setIndex] = useState(firstOpen === -1 ? items.length - 1 : firstOpen);
  const [answers, setAnswers] = useState<Record<string, SavedAnswer>>(saved);
  const [choice, setChoice] = useState<string>(saved[items[firstOpen === -1 ? items.length - 1 : firstOpen]?.id]?.choice ?? "");
  const [freeText, setFreeText] = useState<string>(saved[items[firstOpen === -1 ? items.length - 1 : firstOpen]?.id]?.freeText ?? "");
  // All questions are answered, and the creator wants to look at or change them.
  const [again, setAgain] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [justSaved, setJustSaved] = useState(false);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const navTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // ---- PDF.js viewer state (React lifecycle, lazily loaded) ----
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const docRef = useRef<PdfDoc | null>(null);
  const seqRef = useRef(0);
  // Stepper focus: after Back / Save & next, move focus to the new question so
  // screen readers announce it (instead of leaving it on the pressed button).
  const questionRef = useRef<HTMLHeadingElement>(null);
  const focusQuestionRef = useRef(false);
  const [page, setPage] = useState(0);
  const [total, setTotal] = useState(0);
  const [zoom, setZoom] = useState(1);
  const [folio, setFolio] = useState<number | null>(null);
  const [viewerError, setViewerError] = useState<string | null>(null);
  // Visible notice when a question's anchor is outside the PDF (the viewer then shows page 1, and says so).
  const [anchorNotice, setAnchorNotice] = useState<string | null>(null);
  const [viewerReady, setViewerReady] = useState(false);
  // Text layer of a specific page; only exposed while that page is the one shown.
  const [pageText, setPageText] = useState<{ page: number; text: string } | null>(null);

  const item = items[index];
  const answeredCount = items.filter((it) => answers[it.id]).length;
  const allAnswered = answeredCount === items.length;
  /** The questions are on the screen, and with them the book. */
  const showsQuestions = !allAnswered || again;
  const isClosed = (it: ReviewItemView): boolean => (confirmed === "unknown" ? saved[it.id] !== undefined : confirmed.includes(it.id));
  const firstToChange = items.findIndex((it) => !isClosed(it));
  const toGoBackTo = items.reduce((last, it, at) => (at < index && !isClosed(it) ? at : last), -1);
  const isNoAnswerNeeded = /no answer needed/i.test(item?.question ?? "");
  const hasBlank = /_{3,}/.test(item?.question ?? "");

  // In-memory client draft cache (Task 4: zero egress on navigation, prevents data loss)
  const draftsRef = useRef<Record<string, SavedAnswer>>({});

  function showItem(i: number, saveCurrentDraft = true) {
    if (saveCurrentDraft && items[index]) {
      draftsRef.current[items[index].id] = {
        choice: choice.trim() || null,
        freeText: freeText.trim() || null,
      };
    }
    const target = items[i];
    setIndex(i);
    const cached = draftsRef.current[target.id];
    // A draft stands for the whole answer: a text that was cleared must not come back from the saved one.
    const shown = cached ?? answers[target.id];
    setChoice(shown?.choice ?? "");
    setFreeText(shown?.freeText ?? "");
    setError(null);
    setJustSaved(false);
    focusQuestionRef.current = true;
    setAnchorNotice(null);
    const doc = docRef.current;
    if (doc && target.anchorPage !== null) {
      const view = viewerPageFor(target.anchorPage, doc.numPages, target.code);
      setPage(view.page);
      setAnchorNotice(view.notice);
    }
  }

  /** Something was typed for this question and never saved. An empty draft is no answer, so the saved one stays. */
  function hasUnsavedDraft(id: string, stored: SavedAnswer | undefined): boolean {
    const draft = draftsRef.current[id];
    if (!draft || (!draft.choice && !draft.freeText)) return false;
    return draft.choice !== (stored?.choice?.trim() || null) || draft.freeText !== (stored?.freeText?.trim() || null);
  }

  /** After a saved answer: the next open question (without an answer, or with an unsaved change), else any other open one, else the
   *  next that can be changed, else the end. */
  function moveOn(now: Record<string, SavedAnswer>) {
    const isOpen = (it: ReviewItemView): boolean => !now[it.id] || hasUnsavedDraft(it.id, now[it.id]);
    const later = items.findIndex((it, at) => at > index && isOpen(it));
    const open = later !== -1 ? later : items.findIndex(isOpen);
    const next = open !== -1 || !again ? open : items.findIndex((it, at) => at > index && !isClosed(it));
    if (next === -1) {
      // At the end only saved answers count: a text that was cleared and not saved must not hide the saved one later.
      draftsRef.current = {};
      setAgain(false);
    }
    else showItem(next, false);
    window.scrollTo?.(0, 0);
    busyRef.current = false;
    setBusy(false);
  }

  useEffect(() => {
    return () => {
      if (navTimerRef.current !== null) {
        clearTimeout(navTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (!focusQuestionRef.current) return;
    focusQuestionRef.current = false;
    // preventScroll: saveAndNext already scrolls to the top.
    questionRef.current?.focus({ preventScroll: true });
  }, [index]);

  // Opens the document at the first unanswered question. An Effect Event reads the current items and answers when it runs, so
  // the load effect below depends only on pdfUrl and does not rely on the hydrated props keeping their identity.
  const openAtFirstUnanswered = useEffectEvent((numPages: number) => {
    const start = items.findIndex((it) => !answers[it.id]);
    const opening = items[start === -1 ? index : start];
    // An anchor outside the loaded PDF still opens a real page (page 0 renders nothing), and the creator is told why.
    const view = viewerPageFor(opening?.anchorPage ?? null, numPages, opening?.code ?? "");
    setPage(view.page);
    setAnchorNotice(view.notice);
  });

  // Load the document once per pdfUrl, when it is on the screen; re-render on page/zoom changes.
  useEffect(() => {
    if (!pdfUrl || !showsQuestions || docRef.current) return;
    let disposed = false;
    (async () => {
      try {
        const pdfjs = await import("pdfjs-dist");
        pdfjs.GlobalWorkerOptions.workerSrc = "/pdfjs/pdf.worker.min.mjs";
        const doc = (await pdfjs.getDocument(pdfUrl).promise) as unknown as PdfDoc;
        if (disposed) return;
        docRef.current = doc;
        setTotal(doc.numPages);
        setViewerReady(true);
        openAtFirstUnanswered(doc.numPages);
      } catch (err) {
        if (disposed) return;
        reportReviewFault("pdf_load", err);
        setViewerError("The book did not open. Please reload the page. You can also answer the questions without it.");
      }
    })();
    return () => {
      disposed = true;
    };
  }, [pdfUrl, showsQuestions]);

  useEffect(() => {
    const doc = docRef.current;
    const canvas = canvasRef.current;
    if (!doc || !canvas || !page) return;
    const my = ++seqRef.current;
    let task: { promise: Promise<void>; cancel(): void } | null = null;
    (async () => {
      const pdfPage = await doc.getPage(page);
      if (my !== seqRef.current) return;
      const vp1 = pdfPage.getViewport({ scale: 1 });
      const box = canvas.parentElement?.getBoundingClientRect();
      const fitW = box ? (box.width - 24) / vp1.width : 1;
      const fitH = box ? (box.height - 24) / vp1.height : 1;
      const fit = window.innerWidth <= 900 ? Math.min(fitW, fitH * 2.2) : Math.min(fitW, fitH);
      const scale = fit * zoom;
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const vp = pdfPage.getViewport({ scale: scale * dpr });
      const cssVp = pdfPage.getViewport({ scale });
      canvas.width = Math.floor(vp.width);
      canvas.height = Math.floor(vp.height);
      canvas.style.width = `${Math.floor(cssVp.width)}px`;
      canvas.style.height = `${Math.floor(cssVp.height)}px`;
      const ctx = canvas.getContext("2d");
      if (!ctx) return;
      task = pdfPage.render({ canvasContext: ctx, viewport: vp });
      await task.promise;
    })().catch((err: unknown) => {
      // A superseded render (page/zoom changed) is cancelled on purpose — ignore it.
      if (my !== seqRef.current || (err as { name?: string })?.name === "RenderingCancelledException") return;
      reportReviewFault("page_render", err);
      setViewerError("This page of the book could not be shown. Please reload the page. You can also answer the questions without it.");
    });
    return () => {
      task?.cancel();
    };
    // showsQuestions: the end page has no canvas, so the page is drawn again when the questions come back.
  }, [page, zoom, viewerReady, showsQuestions]);

  // Screen-reader text for the canvas: the real text layer of the shown page.
  useEffect(() => {
    const doc = docRef.current;
    if (!doc || !page) return;
    let cancelled = false;
    (async () => {
      const pdfPage = await doc.getPage(page);
      const content = await pdfPage.getTextContent();
      if (cancelled) return;
      setPageText({ page, text: content.items.map((it) => it.str ?? "").join(" ").replace(/\s+/g, " ").trim() });
    })().catch((err: unknown) => {
      if (cancelled) return;
      reportReviewFault("page_text", err);
      setPageText({ page, text: "" });
    });
    return () => {
      cancelled = true;
    };
  }, [page, viewerReady]);

  // Folio detection (best-effort): printed page numbers from the PDF text.
  useEffect(() => {
    const doc = docRef.current;
    if (!doc || folio !== null) return;
    let cancelled = false;
    (async () => {
      try {
        for (let p = 2; p <= Math.min(total, 20); p++) {
          if (cancelled) return;
          const pdfPage = await doc.getPage(p);
          if (cancelled) return;
          const tc = await pdfPage.getTextContent();
          if (cancelled) return;
          const strs = tc.items.map((t) => t.str ?? "").filter((s) => s.trim());
          const cands = [...strs.slice(-2), ...strs.slice(0, 2)];
          for (const c of cands) {
            if (/^\d{1,3}$/.test(c.trim())) {
              const n = parseInt(c, 10);
              if (n > 0 && n < total) {
                const off = p - n;
                if (off >= 0 && off < 20) {
                  setFolio(off);
                  return;
                }
              }
            }
          }
        }
      } catch (err) {
        // Folio detection is best-effort — log and fall back to raw page numbers.
        if (!cancelled) console.warn("[review] folio detection failed:", err instanceof Error ? err.name : "unknown");
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [total, folio]);

  async function saveAndNext() {
    // Immediate synchronous double-click guard
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);

    const a = choice.trim() || null;
    const f = freeText.trim() || null;
    if (!a && !f) {
      busyRef.current = false;
      setBusy(false);
      setError(
        isNoAnswerNeeded
          ? "Type OK to confirm you've read this, then continue."
          : "Choose an option or write the correct fact before continuing.",
      );
      return;
    }

    // Zero-egress optimization (Task 4): normalize empty string vs null
    const currentSaved = answers[item.id];
    const savedChoice = currentSaved?.choice?.trim() || null;
    const savedFreeText = currentSaved?.freeText?.trim() || null;
    if (currentSaved && savedChoice === a && savedFreeText === f) {
      delete draftsRef.current[item.id];
      setJustSaved(true);
      if (navTimerRef.current !== null) clearTimeout(navTimerRef.current);
      navTimerRef.current = setTimeout(() => {
        moveOn(answers);
      }, 300);
      return;
    }

    setError(null);
    let willNavigate = false;
    try {
      const res = await submitReviewAnswerAction(item.id, a, f);
      if (!res.ok) {
        setError(res.error ?? "Could not save — please try again.");
        return;
      }
      delete draftsRef.current[item.id];
      const updated = { ...answers, [item.id]: { choice: a, freeText: f } };
      setAnswers(updated);
      setJustSaved(true);
      willNavigate = true;
      if (navTimerRef.current !== null) clearTimeout(navTimerRef.current);
      navTimerRef.current = setTimeout(() => {
        moveOn(updated);
      }, 500);
    } catch (err) {
      // Network/runtime rejection: keep the typed answer and let the creator retry.
      reportReviewFault("answer_save", err);
      setError("Could not save — check your connection and try again.");
    } finally {
      if (!willNavigate) {
        busyRef.current = false;
        setBusy(false);
      }
    }
  }

  function endText(): string {
    if (confirmed === "unknown") return "Thank you. We could not check just now whether you have confirmed them.";
    if (firstToChange === -1) return "You have confirmed these answers.";
    // Step 2 then offers consent C1 once more.
    if (hasSigned) return "Some of these answers came after the others were confirmed. Please sign once more in step 2, so that they are covered too.";
    return "Thank you. Next, please confirm that your answers are right and approve your book.";
  }

  const printed = (p: number) => (folio !== null ? Math.max(1, p - folio) : p);

  if (!showsQuestions) {
    return (
      <BrandFrame outerClassName="justify-between">
        <header className="flex items-center justify-between">
          <BrandWordmark href="/creator/dashboard" label="Creator dashboard" />
        </header>
        <main className="mx-auto w-full max-w-[680px] text-center">
          <m.div
            initial={reduced ? { opacity: 0 } : { opacity: 0, y: 24 }}
            animate={reduced ? { opacity: 1 } : { opacity: 1, y: 0, transition: { duration: 0.5, ease: EASE } }}
            className="neu-card rounded-[32px] p-6 sm:p-8"
          >
            <p className="text-[11px] font-mono font-bold uppercase tracking-[0.12em] text-[#296E50]">Review complete</p>
            <h1 className="mt-2 text-2xl sm:text-3xl font-bold tracking-tight text-gray-900">
              Every answer is saved and logged
            </h1>
            <p className="mt-3 text-base text-gray-700">
              {endText()}
            </p>
            <BrandButton href={`/creator/consents${scope}`} className="mt-6 mx-auto">
              Go on to step 2 →
            </BrandButton>
            {confirmed === "unknown" ? (
              <p className="mt-4 text-base text-gray-700">
                To look at or change your answers, please reload this page in a moment.
              </p>
            ) : firstToChange === -1 ? (
              <p className="mt-4 text-base text-gray-700">
                Is something no longer right? Please write to {supportEmail ?? "us"} and we will correct it with you.
              </p>
            ) : (
              <p className="mt-4">
              <button
                type="button"
                onClick={() => {
                  // The step to the next question may still be waiting; it would close the questions again.
                  if (navTimerRef.current !== null) clearTimeout(navTimerRef.current);
                  busyRef.current = false;
                  setBusy(false);
                  setAgain(true);
                  showItem(firstToChange, false);
                }}
                className="min-h-11 text-base font-semibold text-[#296E50] underline"
              >
                Look at or change my answers
              </button>
              </p>
            )}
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

  return (
    <BrandFrame outerClassName="justify-between">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <BrandWordmark href="/creator/dashboard" label="Creator dashboard" />
        <BrandButton
          variant="secondary"
          href={`/creator/dashboard${scope}`}
          data-testid="review-back-to-dashboard"
          className="min-h-11 px-4 py-2"
        >
          ← Back to dashboard
        </BrandButton>
      </header>

      <main className="mx-auto w-full max-w-[1100px]">
        <p className="mb-2 text-[11px] sm:text-xs font-mono font-medium uppercase tracking-[0.16em] text-gray-600">
          Creator Portal
        </p>
        <h1 className="text-3xl sm:text-4xl font-bold leading-[1.15] tracking-tight text-gray-900">Check your book</h1>
        <p className="mt-2 mb-4 text-sm text-gray-700">{bookTitle}: please answer these questions one by one.</p>

        {/* Progress */}
        <p className="mb-1 text-sm font-medium text-gray-700" aria-live="polite">
          Question {index + 1} of {items.length}, {answeredCount} answered
        </p>
        <div className="mb-6 h-1.5 w-full overflow-hidden rounded-full bg-[#dcc7b4]/50" aria-hidden>
          <div
            className="h-full rounded-full bg-[#E8622C] transition-[width] duration-500"
            style={{ width: `${items.length ? (answeredCount / items.length) * 100 : 0}%` }}
          />
        </div>

        <div className="grid grid-cols-1 gap-5 lg:grid-cols-[380px_1fr]">
          {/* Question card */}
          <m.section
            initial={reduced ? { opacity: 0 } : { opacity: 0, y: 32 }}
            animate={reduced ? { opacity: 1 } : { opacity: 1, y: 0, transition: { duration: 0.5, ease: EASE, delay: 0.06 } }}
            className="neu-card self-start rounded-[32px] p-6"
            aria-label="Review question"
          >
            <div className="mb-2 flex items-center justify-between gap-2">
              <span className="text-[11px] font-mono font-bold uppercase tracking-[0.12em] text-[#b3401e]">{item.code}</span>
              <span className="text-sm font-semibold text-gray-600">{KIND_LABEL[item.kind] ?? ""}</span>
            </div>
            <h2
              id="review-question-text"
              ref={questionRef}
              tabIndex={-1}
              className="text-base font-medium leading-relaxed text-gray-900 rounded-md focus-visible:outline focus-visible:outline-[3px] focus-visible:outline-offset-2 focus-visible:outline-[#E8622C]"
            >
              {item.question}
            </h2>

            {hasBlank && (
              <p className="mt-3 rounded-2xl bg-[#fff2e4]/60 p-3 text-sm text-gray-700">
                Some choices have a blank (<b>____</b>) for a figure. Pick the closest one, then complete it in the <b>Other / the correct fact</b> box below —
                write amounts in full, e.g. &ldquo;about $12,000 a year, covered by dividends&rdquo;.
              </p>
            )}
            {item.options.length === 0 && !isNoAnswerNeeded && (
              <p className="mt-3 rounded-2xl bg-[#fff2e4]/60 p-3 text-sm text-gray-700">
                This one has <b>no preset choices</b> on purpose — write the actual figure or fact in the box below.
              </p>
            )}
            {isNoAnswerNeeded && (
              <p className="mt-3 rounded-2xl bg-[#fff2e4]/60 p-3 text-sm text-gray-700">
                <b>No answer is needed</b> — the editor already resolved this. Just type <b>OK</b> below to confirm you understand.
              </p>
            )}

            {/* An answer given before the scripts run would be lost, so nothing here can be used until then. The same holds for a change while the
                answer is being saved. */}
            <fieldset disabled={!hydrated || busy} className="min-w-0" aria-labelledby="review-question-text">
              {item.options.length > 0 && (
                <div
                  className="mt-4 flex flex-col gap-2"
                  role="radiogroup"
                  aria-labelledby="review-question-text"
                >
                  {item.options.map((opt) => (
                    <label
                      key={opt.key}
                      className="flex cursor-pointer items-start gap-2.5 rounded-2xl border border-[#dcc7b4] bg-white p-3 text-sm text-gray-900 transition-colors has-[:checked]:border-[#E8622C] has-[:checked]:bg-[#fff2e4]/60"
                    >
                      <input
                        type="radio"
                        name={`opt-${item.id}`}
                        value={opt.key}
                        checked={choice === opt.key}
                        onChange={() => setChoice(opt.key)}
                        className="mt-0.5 accent-[#E8622C]"
                      />
                      <span>{opt.label}</span>
                    </label>
                  ))}
                </div>
              )}

              <label htmlFor="freetext" className="mt-4 block text-sm font-semibold text-gray-900">
                Other / the correct fact
              </label>
              <p className="mt-1 text-sm text-gray-600">
                If no choice fits, or a figure is missing, please write it here in full.
              </p>
              <textarea
                id="freetext"
                value={freeText}
                onChange={(e) => setFreeText(e.target.value)}
                maxLength={ANSWER_MAX_CHARS}
                rows={3}
                aria-describedby="review-question-text"
                className="mt-2 w-full rounded-2xl border border-[#dcc7b4] bg-white px-4 py-3 text-base text-gray-900 placeholder:text-gray-500 hover:border-[#bfa48b] transition-colors focus-visible:outline focus-visible:outline-[3px] focus-visible:outline-offset-2 focus-visible:outline-[#E8622C]"
                placeholder="Write the correct fact here…"
              />

              {error && (
                <p className="mt-3 text-sm font-medium text-[#b3401e]" role="alert">
                  {error}
                </p>
              )}
              {justSaved && !error && (
                <p className="mt-3 text-sm text-[#296E50]" aria-live="polite">
                  Saved. You can stop here and go on later.
                </p>
              )}

              <div className="mt-4 flex items-center justify-between gap-3">
                <BrandButton
                  variant="secondary"
                  type="button"
                  onClick={() => {
                    // Pressed in the same moment as Save & next: the button is not yet disabled on the screen.
                    if (busyRef.current) return;
                    showItem(toGoBackTo);
                  }}
                  disabled={toGoBackTo === -1 || busy}
                  className="min-h-11 px-5"
                >
                  ← Back
                </BrandButton>
                <BrandButton
                  type="button"
                  onClick={() => void saveAndNext()}
                  disabled={busy}
                  className="min-h-11 self-auto px-6"
                >
                  {busy ? "Saving…" : "Save & next"}
                </BrandButton>
              </div>
            </fieldset>
          </m.section>

          {/* PDF reader */}
          <m.section
            initial={reduced ? { opacity: 0 } : { opacity: 0, y: 32 }}
            animate={reduced ? { opacity: 1 } : { opacity: 1, y: 0, transition: { duration: 0.5, ease: EASE, delay: 0.12 } }}
            className="neu-card flex min-h-[70vh] flex-col rounded-[32px] p-6"
            aria-label="Book excerpt"
          >
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
              <span className="min-w-0 flex-1 truncate text-xs font-mono font-semibold uppercase tracking-[0.08em] text-gray-600">
                The book — review copy
              </span>
              <span className="flex items-center gap-1.5">
                <BrandButton
                  variant="secondary"
                  type="button"
                  onClick={() => setZoom((z) => Math.max(0.5, +(z - 0.15).toFixed(2)))}
                  aria-label="Zoom out"
                  className="min-h-8 px-2.5 py-1"
                >
                  −
                </BrandButton>
                <BrandButton
                  variant="secondary"
                  type="button"
                  onClick={() => setZoom(1)}
                  className="min-h-8 px-2.5 py-1 text-xs"
                >
                  Reset
                </BrandButton>
                <BrandButton
                  variant="secondary"
                  type="button"
                  onClick={() => setZoom((z) => Math.min(3, +(z + 0.15).toFixed(2)))}
                  aria-label="Zoom in"
                  className="min-h-8 px-2.5 py-1"
                >
                  +
                </BrandButton>
              </span>
            </div>

            <div className="flex flex-1 items-center justify-center overflow-auto rounded-2xl bg-white/80 p-3">
              {pdfFailed ? (
                <p className="max-w-[420px] text-center text-sm text-[#b3401e]">
                  Your review PDF could not be opened just now. You can still answer from the questions shown, or reload in a moment.
                </p>
              ) : !pdfUrl ? (
                <p className="max-w-[420px] text-center text-sm text-gray-600">
                  No review PDF was attached to your product yet. You can still answer from the questions shown.
                </p>
              ) : viewerError ? (
                <p className="max-w-[420px] text-center text-sm text-[#b3401e]">{viewerError}</p>
              ) : !viewerReady ? (
                <p className="text-sm text-gray-600">Loading the book…</p>
              ) : (
                <>
                  <canvas
                    ref={canvasRef}
                    role="img"
                    aria-label={`Book page ${printed(page)} of ${printed(total)}, shown for question ${item.code}`}
                    aria-describedby="review-page-text review-question-text"
                    className="max-w-full rounded-lg shadow-[0_2px_10px_rgba(43,37,32,0.08)]"
                  />
                  <div id="review-page-text" className="sr-only">
                    {pageText?.page !== page
                      ? `Loading the text of book page ${printed(page)}…`
                      : pageText.text
                        ? `Text of book page ${printed(page)}: ${pageText.text}`
                        : `Book page ${printed(page)} has no extractable text.`}
                  </div>
                </>
              )}
            </div>

            {anchorNotice && (
              <p role="status" className="mt-3 text-center text-sm text-[#b3401e]">
                {anchorNotice}
              </p>
            )}

            {viewerReady && (
              <div className="mt-3 flex items-center justify-center gap-3">
                <BrandButton
                  variant="secondary"
                  type="button"
                  onClick={() => setPage((p) => Math.max(1, p - 1))}
                  disabled={page <= 1}
                  className="min-h-9 px-3 py-1"
                >
                  ‹ Prev
                </BrandButton>
                <span className="text-sm text-gray-600">
                  book page <b className="text-gray-900">{printed(page)}</b> of <span>{printed(total)}</span>
                </span>
                <BrandButton
                  variant="secondary"
                  type="button"
                  onClick={() => setPage((p) => Math.min(total, p + 1))}
                  disabled={page >= total}
                  className="min-h-9 px-3 py-1"
                >
                  Next ›
                </BrandButton>
              </div>
            )}
          </m.section>
        </div>
      </main>

      <BrandFooter>
        <a href="/privacy.html" className="hover:text-gray-700 transition-colors">Privacy Policy</a>
        <a href="/terms.html" className="hover:text-gray-700 transition-colors">Terms of Service</a>
        {supportEmail ? <span>{supportEmail}</span> : null}
      </BrandFooter>
    </BrandFrame>
  );
}
