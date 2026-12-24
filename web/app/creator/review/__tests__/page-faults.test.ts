import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReactElement } from "react";

const captureException = vi.hoisted(() => vi.fn());
const getPortalSession = vi.hoisted(() => vi.fn());
vi.mock("server-only", () => ({}));
vi.mock("@sentry/nextjs", () => ({ captureException }));
vi.mock("../../../../src/lib/supabase-server", () => ({ getPortalSession }));
vi.mock("../review-client", () => ({ default: () => null }));

import ReviewPage from "../page";

type Answer = { data: unknown; error: { message: string } | null };
const down = (what: string): Answer => ({ data: null, error: { message: `${what} down` } });
const good: Record<string, Answer> = {
  products: { data: [{ id: "p1", slug: "book", title: "Book", release_path: "p1/book.pdf" }], error: null },
  review_items: { data: [{ id: "i1", code: "Q1", kind: "choice", question: "?", options: [], anchor: { page: 3 }, product_id: "p1" }], error: null },
  review_answers: { data: [], error: null },
  review_pdf_link: { data: { signedUrl: "https://files.example/book.pdf" }, error: null },
};

/** Opens the page with one answer changed. Every query step returns the same chain, which resolves to the table's answer. */
async function open(changed: Record<string, Answer | Error> = {}): Promise<ReactElement<Record<string, unknown>>> {
  const answers = { ...good, ...changed };
  const settle = (name: string) => (answers[name] instanceof Error ? Promise.reject(answers[name]) : Promise.resolve(answers[name]));
  const from = (table: string) => {
    const chain: unknown = new Proxy({}, {
      get: (_target, step) => (step === "then" ? (...done: Parameters<Promise<unknown>["then"]>) => settle(table).then(...done) : () => chain),
    });
    return chain;
  };
  getPortalSession.mockResolvedValue({ supabase: { from, storage: { from: () => ({ createSignedUrl: () => settle("review_pdf_link") }) } } });
  return (await ReviewPage()) as ReactElement<Record<string, unknown>>;
}

describe("review page: a failed read is reported, not only shown", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => vi.restoreAllMocks());

  it("reports nothing when every read works", async () => {
    const page = await open();
    expect(page.props.pdfUrl).toBe("https://files.example/book.pdf");
    expect(page.props.pdfFailed).toBe(false);
    expect(captureException).not.toHaveBeenCalled();
  });

  it.each([
    ["products", "We couldn't load your review."],
    ["review_items", "We couldn't load your review items."],
    ["review_answers", "We couldn't load your saved answers."],
  ])("a failed %s read is reported once and shown", async (query, title) => {
    const page = await open({ [query]: down(query) });
    expect(page.props.title).toBe(title);
    expect(captureException).toHaveBeenCalledTimes(1);
    expect(captureException).toHaveBeenCalledWith(expect.objectContaining({ message: `${query} down` }), { tags: { surface: "review", query } });
  });

  it("a product without a PDF is not a fault", async () => {
    const page = await open({ products: { data: [{ id: "p1", slug: "book", title: "Book", release_path: null }], error: null }, review_pdf_link: down("review_pdf_link") });
    expect(page.props).toMatchObject({ pdfUrl: null, pdfFailed: false });
    expect(captureException).not.toHaveBeenCalled();
  });

  it.each([
    ["refused", down("review_pdf_link"), "review_pdf_link down"],
    ["broken", new Error("review_pdf_link down"), "review_pdf_link down"],
    ["missing", { data: null, error: null }, "storage returned neither a link nor an error"],
  ])("a %s PDF link is reported once, and the questions still open", async (_case, answer, message) => {
    const page = await open({ review_pdf_link: answer });
    expect(page.props.pdfUrl).toBeNull();
    expect(page.props.pdfFailed).toBe(true);
    expect(page.props.items).toHaveLength(1);
    expect(captureException).toHaveBeenCalledTimes(1);
    expect(captureException).toHaveBeenCalledWith(expect.objectContaining({ message }), { tags: { surface: "review", query: "review_pdf_link" } });
  });
});
