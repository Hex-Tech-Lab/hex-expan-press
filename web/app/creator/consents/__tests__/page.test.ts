import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const sentryCaptureMock = vi.hoisted(() => vi.fn());
vi.mock("@sentry/nextjs", () => ({
  captureException: sentryCaptureMock,
}));

vi.mock("next/navigation", () => ({
  redirect: vi.fn((url: string) => {
    throw new Error(`REDIRECT:${url}`);
  }),
}));

const getPortalSessionMock = vi.hoisted(() => vi.fn());
vi.mock("../../../../src/lib/supabase-server", () => ({
  getVerifiedPortalSession: getPortalSessionMock,
}));

const resolveProductMock = vi.hoisted(() => vi.fn());
vi.mock("../../../../src/lib/creator-product", () => ({
  resolveCreatorProduct: async (...args: unknown[]) => ({ choices: null, scope: "", ...(await resolveProductMock(...args)) }),
}));

const loadCreatorConsentRowsMock = vi.hoisted(() => vi.fn());
vi.mock("../../../../src/lib/creator-consents", () => ({
  loadCreatorConsentRows: loadCreatorConsentRowsMock,
}));

const cards = vi.hoisted(() => vi.fn());
vi.mock("../consent-cards", () => ({
  default: (props: unknown) => {
    cards(props);
    return React.createElement("div", null, "consent cards");
  },
}));
const readAgreementMock = vi.hoisted(() => vi.fn());
vi.mock("../../../../src/lib/agreement-in-force", () => ({ readAgreement: readAgreementMock }));
const reviewStateMock = vi.hoisted(() => vi.fn());
vi.mock("../../../../src/lib/review-state", () => ({ loadReviewState: reviewStateMock }));
const releaseFileLinkMock = vi.hoisted(() => vi.fn());
vi.mock("../../../../src/lib/release-file", () => ({ releaseFileLink: releaseFileLinkMock }));

import ConsentsPage from "../page";

describe("ConsentsPage query failures", () => {
  let consoleError: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    sentryCaptureMock.mockClear();
    getPortalSessionMock.mockReset();
    resolveProductMock.mockReset();
    loadCreatorConsentRowsMock.mockReset();
    reviewStateMock.mockReset().mockResolvedValue({ state: { shown: ["i1"], withheld: false, open: 0, later: 0 }, error: null });
    getPortalSessionMock.mockResolvedValue({ supabase: {} });
    releaseFileLinkMock.mockReset().mockResolvedValue({ url: "https://files.example.test/x", error: null });
  });

  afterEach(() => {
    consoleError.mockRestore();
  });

  it("a revoked session goes to sign-in before anything is read", async () => {
    getPortalSessionMock.mockResolvedValue(null);
    await expect(ConsentsPage({ searchParams: Promise.resolve({}) })).rejects.toThrow("REDIRECT:/creator/signin");
    expect(resolveProductMock).not.toHaveBeenCalled();
    expect(releaseFileLinkMock).not.toHaveBeenCalled();
  });

  it("a creator with several books chooses one first, and nothing is read for a guessed book", async () => {
    resolveProductMock.mockResolvedValueOnce({ product: null, error: null, choices: [{ id: "p1", title: "One", slug: "one" }, { id: "p2", title: " ", slug: "two" }] });
    const html = renderToStaticMarkup(await ConsentsPage({ searchParams: Promise.resolve({ product: "other" }) }));
    expect(resolveProductMock).toHaveBeenCalledWith(expect.anything(), expect.any(String), "other");
    expect(html).toContain('href="/creator/consents?product=p2"');
    expect(html).toMatch(/One<span[^>]*>one<\/span>/); // the slug tells two books with one title apart
    expect(html).toMatch(/Untitled book<span[^>]*>two<\/span>/);
    expect(loadCreatorConsentRowsMock).not.toHaveBeenCalled();
    expect(sentryCaptureMock).not.toHaveBeenCalled();
  });

  it("reports a products read failure to Sentry as an Error carrying the message", async () => {
    resolveProductMock.mockResolvedValueOnce({ product: null, error: { message: "products unavailable" } });
    const html = renderToStaticMarkup(await ConsentsPage({ searchParams: Promise.resolve({}) }));
    expect(html).toContain('role="alert"');
    expect(sentryCaptureMock).toHaveBeenCalledTimes(1);
    const [captured, context] = sentryCaptureMock.mock.calls[0] as [unknown, unknown];
    expect(captured).toBeInstanceOf(Error);
    expect((captured as Error).message).toBe("products unavailable");
    expect(context).toEqual({ tags: { surface: "consents", query: "products" } });
  });

  it("tells a creator without a book that there is nothing to sign yet, and reports no fault", async () => {
    resolveProductMock.mockResolvedValueOnce({ product: null, error: null });
    const html = renderToStaticMarkup(await ConsentsPage({ searchParams: Promise.resolve({}) }));
    expect(html).toContain("No consents to sign yet.");
    expect(html).not.toContain("temporary problem");
    expect(loadCreatorConsentRowsMock).not.toHaveBeenCalled();
    expect(sentryCaptureMock).not.toHaveBeenCalled();
    expect(consoleError).not.toHaveBeenCalled();
  });

  it.each([
    ["signed", { hasC3: true, agreementNotInForce: false }],
    ["not_in_force", { hasC3: false, agreementNotInForce: true }],
    ["none", { hasC3: false, agreementNotInForce: false }],
  ])("shows the agreement as the database rule says: %s", async (agreement, props) => {
    resolveProductMock.mockResolvedValueOnce({ product: { id: "p1", title: "Book", creator_id: "cr1", release_sha256: "a".repeat(64) }, error: null });
    loadCreatorConsentRowsMock.mockResolvedValueOnce({ rows: [{ id: "c3", product_id: "p1", kind: "C3_revenue_split", decision: "given" }], error: null });
    readAgreementMock.mockResolvedValueOnce({ agreement, error: null });
    renderToStaticMarkup(await ConsentsPage({ searchParams: Promise.resolve({}) }));
    expect(readAgreementMock).toHaveBeenLastCalledWith(true, "cr1", "p1");
    expect(cards).toHaveBeenLastCalledWith(expect.objectContaining(props));
    expect(sentryCaptureMock).not.toHaveBeenCalled();
  });

  it.each([
    ["release/My_Book.pdf", "A".repeat(64), { sha256: "a".repeat(64), fileName: "My_Book.pdf", url: "https://files.example.test/x" }],
    ["release/My_Book.pdf", null, null],
    [null, "a".repeat(64), null],
    ["  ", "a".repeat(64), null],
  ])("hands the card the file to approve: %s, %s", async (release_path, release_sha256, release) => {
    resolveProductMock.mockResolvedValueOnce({ product: { id: "p1", title: "Book", creator_id: "cr1", release_sha256, release_path }, error: null });
    loadCreatorConsentRowsMock.mockResolvedValueOnce({ rows: [], error: null });
    readAgreementMock.mockResolvedValueOnce({ agreement: "none", error: null });
    renderToStaticMarkup(await ConsentsPage({ searchParams: Promise.resolve({}) }));
    expect(cards).toHaveBeenLastCalledWith(expect.objectContaining({ release }));
  });

  it("names the file without a link when its link fails, and reports that once", async () => {
    resolveProductMock.mockResolvedValueOnce({ product: { id: "p1", title: "Book", creator_id: "cr1", release_sha256: "a".repeat(64), release_path: "release/My_Book.pdf" }, error: null });
    loadCreatorConsentRowsMock.mockResolvedValueOnce({ rows: [], error: null });
    readAgreementMock.mockResolvedValueOnce({ agreement: "none", error: null });
    const error = new Error("storage down");
    releaseFileLinkMock.mockResolvedValueOnce({ url: null, error });
    renderToStaticMarkup(await ConsentsPage({ searchParams: Promise.resolve({}) }));
    expect(cards).toHaveBeenLastCalledWith(expect.objectContaining({ release: { sha256: "a".repeat(64), fileName: "My_Book.pdf", url: null } }));
    expect(sentryCaptureMock).toHaveBeenCalledExactlyOnceWith(error, { tags: { surface: "consents", query: "release_file_link" } });
  });

  it("shows a notice and reports it when the agreement check fails", async () => {
    resolveProductMock.mockResolvedValueOnce({ product: { id: "p1", title: "Book", creator_id: "cr1", release_sha256: "a".repeat(64) }, error: null });
    loadCreatorConsentRowsMock.mockResolvedValueOnce({ rows: [], error: null });
    const error = new Error("rule unavailable");
    readAgreementMock.mockResolvedValueOnce({ agreement: "none", error });
    expect(renderToStaticMarkup(await ConsentsPage({ searchParams: Promise.resolve({}) }))).toContain("load your agreement status");
    expect(sentryCaptureMock).toHaveBeenCalledExactlyOnceWith(error, { tags: { surface: "consents", query: "agreement" } });
  });

  const BOOK = { product: { id: "p1", title: "Book", creator_id: "cr1", release_sha256: "a".repeat(64), release_path: null }, error: null };
  const C1 = { id: "c1", kind: "C1_data_accuracy", decision: "given", product_id: "p1", supersedes: null, supersedes_ids: null, signed_at: "2026-12-31T10:00:00Z" };
  it.each([
    ["open questions, not signed", [], { open: 2, later: 0, withheld: false }, { hasC1: false, laterAnswers: false, openQuestions: 2 }],
    ["everything answered and signed", [C1], { open: 0, later: 0, withheld: false }, { hasC1: true, laterAnswers: false, openQuestions: 0 }],
    ["an answer from after the signature", [C1], { open: 0, later: 1, withheld: false }, { hasC1: false, laterAnswers: true, openQuestions: 0 }],
    ["questions still being checked", [], { open: 0, later: 0, withheld: true }, { hasC1: false, questionsWithheld: true }],
  ])("hands C1 what the questions say: %s", async (_case, rows, state, props) => {
    resolveProductMock.mockResolvedValueOnce(BOOK);
    loadCreatorConsentRowsMock.mockResolvedValueOnce({ rows, error: null });
    readAgreementMock.mockResolvedValueOnce({ agreement: "none", error: null });
    reviewStateMock.mockResolvedValueOnce({ state: { shown: [], ...state }, error: null });
    renderToStaticMarkup(await ConsentsPage({ searchParams: Promise.resolve({}) }));
    expect(cards).toHaveBeenLastCalledWith(expect.objectContaining(props));
    expect(reviewStateMock).toHaveBeenCalledExactlyOnceWith(expect.anything(), "p1", rows);
  });

  it("offers nothing to sign when the questions cannot be read, and reports it once", async () => {
    resolveProductMock.mockResolvedValueOnce(BOOK);
    loadCreatorConsentRowsMock.mockResolvedValueOnce({ rows: [], error: null });
    reviewStateMock.mockResolvedValueOnce({ state: null, error: { message: "answers down" } });
    expect(renderToStaticMarkup(await ConsentsPage({ searchParams: Promise.resolve({}) }))).toContain("check your answers");
    expect(sentryCaptureMock).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ message: "answers down" }), { tags: { surface: "consents", query: "review_state" } });
  });

  it("reports a consents read failure to Sentry as an Error carrying the message", async () => {
    resolveProductMock.mockResolvedValueOnce({
      product: { id: "p1", title: "Book", creator_id: "cr1", release_sha256: "a".repeat(64) },
      error: null,
    });
    loadCreatorConsentRowsMock.mockResolvedValueOnce({ rows: [], error: { message: "consents unavailable" } });
    const html = renderToStaticMarkup(await ConsentsPage({ searchParams: Promise.resolve({}) }));
    expect(html).toContain('role="alert"');
    expect(sentryCaptureMock).toHaveBeenCalledTimes(1);
    const [captured, context] = sentryCaptureMock.mock.calls[0] as [unknown, unknown];
    expect(captured).toBeInstanceOf(Error);
    expect((captured as Error).message).toBe("consents unavailable");
    expect(context).toEqual({ tags: { surface: "consents", query: "consents" } });
  });
});
