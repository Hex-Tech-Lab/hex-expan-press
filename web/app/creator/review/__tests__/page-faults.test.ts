import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReactElement } from "react";

const captureException = vi.hoisted(() => vi.fn());
const getPortalSession = vi.hoisted(() => vi.fn());
vi.mock("server-only", () => ({}));
vi.mock("@sentry/nextjs", () => ({ captureException }));
vi.mock("../../../../src/lib/supabase-server", () => ({ getVerifiedPortalSession: getPortalSession }));
vi.mock("../review-client", () => ({ default: () => null }));

const createSignedUrl = vi.hoisted(() => vi.fn());
vi.mock("../../../../../payments/src/supabase_admin", () => ({ getSupabaseAdmin: async () => ({ storage: { from: () => ({ createSignedUrl }) } }) }));

import ReviewPage from "../page";

type Answer = { data: unknown; error: { message: string } | null };
const down = (what: string): Answer => ({ data: null, error: { message: `${what} down` } });
const good: Record<string, Answer> = {
  products: { data: [{ id: "p1", slug: "book", title: "Book", release_path: "p1/book.pdf", creator_id: "cr1" }], error: null },
  review_items: { data: [{ id: "i1", code: "Q1", kind: "choice", question: "?", options: [], anchor: { page: 3 }, product_id: "p1" }], error: null },
  review_answers: { data: [], error: null },
  consents: { data: [], error: null },
  release_file_link: { data: { signedUrl: "https://files.example/book.pdf" }, error: null },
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
  getPortalSession.mockResolvedValue({ supabase: { from } });
  createSignedUrl.mockImplementation(() => settle("release_file_link"));
  return (await ReviewPage({ searchParams: Promise.resolve({}) })) as ReactElement<Record<string, unknown>>;
}

describe("review page: a failed read is reported, not only shown", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => vi.restoreAllMocks());

  it("a revoked session goes to sign-in, and no link is made", async () => {
    getPortalSession.mockResolvedValue(null);
    await expect(ReviewPage({ searchParams: Promise.resolve({}) })).rejects.toMatchObject({ digest: expect.stringContaining("/creator/signin") });
    expect(createSignedUrl).not.toHaveBeenCalled();
  });

  const ANSWERED = { review_answers: { data: [{ item_id: "i1", choice: "yes", free_text: null, answered_at: "2026-12-31T11:00:00Z" }], error: null } };
  const C1 = { id: "c1", kind: "C1_data_accuracy", decision: "given", product_id: "p1", supersedes: null, supersedes_ids: null, document_sha256: null, signed_at: "2026-12-31T12:00:00Z" };
  it.each([
    ["no consent yet", { ...ANSWERED, consents: { data: [], error: null } }, [], 0],
    ["signed for", { ...ANSWERED, consents: { data: [C1], error: null } }, ["i1"], 0],
    ["answered after the signature", { ...ANSWERED, consents: { data: [{ ...C1, signed_at: "2026-12-31T10:00:00Z" }], error: null } }, [], 0],
    ["signed for, and a newer one slipped in", { consents: { data: [C1], error: null }, review_answers: { data: [{ ...ANSWERED.review_answers.data[0], answered_at: "2026-12-31T13:00:00Z" }, ANSWERED.review_answers.data[0]], error: null } }, ["i1"], 0],
    ["the consents cannot be read", { ...ANSWERED, consents: down("consents") }, "unknown", 1],
    ["nothing answered yet", { consents: { data: [], error: null } }, [], 0],
    ["nothing answered yet, but signed for already", { consents: { data: [C1], error: null } }, [], 0],
  ])("answers count as confirmed: %s", async (_case, changed, confirmed, reports) => {
    const page = await open(changed);
    expect(page.props.confirmed).toEqual(confirmed);
    expect(page.props.hasSigned).toBe(/signed for|after the signature/.test(_case));
    expect(captureException).toHaveBeenCalledTimes(reports);
  });

  it.each([
    ["the key", "B", "B"],
    ["the words an older page stored", "Yes, in 2019", "A"],
    ["words that are another option's key", "A", "A"],
    ["a choice the question no longer offers", "C", null],
    ["no choice", null, null],
  ])("a saved choice comes back as a key the question offers: %s", async (_case, choice, key) => {
    const options = [{ key: "A", label: "Yes, in 2019" }, { key: "B", label: "A" }];
    const page = await open({
      review_items: { data: [{ ...(good.review_items.data as object[])[0], options }], error: null },
      review_answers: { data: [{ item_id: "i1", choice, free_text: "my note", answered_at: "2026-09-26T11:00:00Z" }], error: null },
    });
    expect(page.props.saved).toEqual({ i1: { choice: key, freeText: "my note", answeredAt: "2026-09-26T11:00:00Z" } });
  });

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

  it.each([
    ["review_items", "We couldn't load your review items."],
    ["review_answers", "We couldn't load your saved answers."],
  ])("an empty %s reply without an error is a fault, never 'nothing there'", async (query, title) => {
    const page = await open({ [query]: { data: null, error: null } });
    expect(page.props.title).toBe(title);
    expect(captureException).toHaveBeenCalledTimes(1);
    expect(captureException).toHaveBeenCalledWith(
      expect.objectContaining({ message: "the database returned neither rows nor an error" }),
      { tags: { surface: "review", query } },
    );
  });

  it("a review without questions yet is not a fault", async () => {
    const page = await open({ review_items: { data: [], error: null } });
    expect(page.props.title).toBe("No review items yet.");
    expect(captureException).not.toHaveBeenCalled();
  });

  const question = (code: string, anchor: unknown) => ({ id: code, code, kind: "choice", question: "?", options: [], anchor, product_id: "p1" });
  it.each([
    ["some", [question("Q1", { page: 3 }), question("Q2", null)], "1 of 2 questions withheld, no page in the book: Q2"],
    ["all", [question("Q2", {}), question("Q1", { page: 0 })], "2 of 2 questions withheld, no page in the book: Q1, Q2"],
  ])("when %s questions have no page, the withheld ones are named in one report", async (which, data, message) => {
    const page = await open({ review_items: { data, error: null } });
    if (which === "all") expect(page.props.title).toBe("Your review questions are being checked.");
    else expect(page.props.items).toEqual([expect.objectContaining({ code: "Q1", anchorPage: 3 })]);
    expect(captureException).toHaveBeenCalledTimes(1);
    expect(captureException).toHaveBeenCalledWith(expect.objectContaining({ message }), { tags: { surface: "review", query: "review_items_page" } });
  });

  it("a product without a PDF is not a fault", async () => {
    const page = await open({ products: { data: [{ id: "p1", slug: "book", title: "Book", release_path: null, creator_id: "cr1" }], error: null }, release_file_link: down("release_file_link") });
    expect(page.props).toMatchObject({ pdfUrl: null, pdfFailed: false });
    expect(captureException).not.toHaveBeenCalled();
  });

  it.each([
    ["refused", down("release_file_link"), "release_file_link down"],
    ["broken", new Error("release_file_link down"), "release_file_link down"],
    ["missing", { data: null, error: null }, "storage returned neither a link nor an error"],
  ])("a %s PDF link is reported once, and the questions still open", async (_case, answer, message) => {
    const page = await open({ release_file_link: answer });
    expect(page.props.pdfUrl).toBeNull();
    expect(page.props.pdfFailed).toBe(true);
    expect(page.props.items).toHaveLength(1);
    expect(captureException).toHaveBeenCalledTimes(1);
    expect(captureException).toHaveBeenCalledWith(expect.objectContaining({ message }), { tags: { surface: "review", query: "release_file_link" } });
  });
});
