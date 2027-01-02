// Sibling regression tests for the Wave 6.1 review-answer Server Action
// (qa-intel rule: auth-bearing changes need sibling tests).
// Contract: ssr session fail-closed; empty answers rejected; the write goes
// through the submit_review_answer RPC under the RLS identity.
import { describe, it, expect, vi, beforeEach } from "vitest";

const sentryCaptureMock = vi.hoisted(() => vi.fn());
vi.mock("@sentry/nextjs", () => ({ captureException: sentryCaptureMock }));

const rpcMock = vi.fn();
// The action reads the item's anchor before the RPC. Default: an anchored item on page 3.
const itemMock = vi.fn(
  async (): Promise<{ data: { anchor: unknown; product_id?: string } | null; error: { message: string } | null }> => ({
    data: { anchor: { page: 3 } },
    error: null,
  }),
);

vi.mock("../../../../src/lib/supabase-server", () => ({
  getVerifiedPortalSession: vi.fn(async () => ({
    user: { id: "u1", email: "a@b.c" },
    supabase: {
      rpc: rpcMock,
      from: () => ({
        select: () => ({
          eq: () => ({ maybeSingle: () => itemMock() }),
        }),
      }),
    },
  })),
}));

vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Error(`NEXT_REDIRECT:${url}`);
  },
}));

vi.mock("next/cache", () => ({
  revalidatePath: vi.fn(),
}));

const confirmedMock = vi.hoisted(() => vi.fn());
vi.mock("../../../../src/lib/confirmed-answer", () => ({ answerIsConfirmed: confirmedMock }));

import { submitReviewAnswerAction } from "../actions";

describe("submitReviewAnswerAction (Wave 6.1)", () => {
  beforeEach(() => {
    rpcMock.mockReset();
    sentryCaptureMock.mockReset();
    rpcMock.mockResolvedValue({ error: null });
    confirmedMock.mockReset().mockResolvedValue({ confirmed: false, error: null });
    itemMock.mockReset();
    itemMock.mockResolvedValue({ data: { anchor: { page: 3 }, product_id: "p1" }, error: null });
  });

  it("refuses an unanchored item without calling the RPC, so it cannot be answered by id", async () => {
    itemMock.mockResolvedValueOnce({ data: { anchor: null }, error: null });
    const res = await submitReviewAnswerAction("item-1", "A", null);
    expect(res.ok).toBe(false);
    expect(sentryCaptureMock.mock.calls).toEqual([[expect.any(Error), { level: "warning", tags: { surface: "review", reason: "not_anchored" } }]]);
    expect(rpcMock).not.toHaveBeenCalled();
  });

  it("refuses an item whose anchor has no page (touchpoints without a page)", async () => {
    itemMock.mockResolvedValueOnce({ data: { anchor: { touchpoints: [{}] } }, error: null });
    const res = await submitReviewAnswerAction("item-1", "A", null);
    expect(res.ok).toBe(false);
    expect(sentryCaptureMock.mock.calls).toEqual([[expect.any(Error), { level: "warning", tags: { surface: "review", reason: "not_anchored" } }]]);
    expect(rpcMock).not.toHaveBeenCalled();
  });

  it("refuses an item that does not exist or is not visible to the caller", async () => {
    itemMock.mockResolvedValueOnce({ data: null, error: null });
    const res = await submitReviewAnswerAction("item-missing", "A", null);
    expect(res.ok).toBe(false);
    expect(sentryCaptureMock.mock.calls).toEqual([[expect.any(Error), { level: "warning", tags: { surface: "review", reason: "not_found" } }]]);
    expect(rpcMock).not.toHaveBeenCalled();
  });

  it("fails closed with a session-expired error when there is no session (no redirect — the client stepper shows it)", async () => {
    const { getVerifiedPortalSession } = await import("../../../../src/lib/supabase-server");
    (getVerifiedPortalSession as ReturnType<typeof vi.fn>).mockResolvedValueOnce(null);
    const res = await submitReviewAnswerAction("item-1", "A", null);
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/session expired/i);
    expect(sentryCaptureMock).not.toHaveBeenCalled();
    expect(rpcMock).not.toHaveBeenCalled();
  });

  it("rejects a completely empty answer without writing", async () => {
    const res = await submitReviewAnswerAction("item-1", null, "   ");
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/choose an option or write/i);
    expect(rpcMock).not.toHaveBeenCalled();
  });

  it("rejects an answer that is longer than the database takes, without writing", async () => {
    const res = await submitReviewAnswerAction("item1", null, "x".repeat(10_001));
    expect(res).toMatchObject({ ok: false, error: expect.stringContaining("10,000 characters") });
    expect(rpcMock).not.toHaveBeenCalled();
  });

  it("persists through the RPC with the exact arguments", async () => {
    const res = await submitReviewAnswerAction("item-1", "A", "about $9,000 a year");
    expect(res).toEqual({ ok: true });
    expect(sentryCaptureMock).not.toHaveBeenCalled();
    expect(rpcMock).toHaveBeenCalledWith("submit_review_answer", {
      item_id: "item-1",
      choice: "A",
      free_text: "about $9,000 a year",
    });
  });

  it("an answer the creator has signed for is not changed, also from an older tab", async () => {
    confirmedMock.mockResolvedValueOnce({ confirmed: true, error: null });
    const res = await submitReviewAnswerAction("item-1", "A", null);
    expect(res.error).toMatch(/already confirmed this answer.*write to \S+@\S+\.$/);
    expect(confirmedMock.mock.calls.map((call) => call.slice(1))).toEqual([["item-1", "p1"]]);
    expect(rpcMock).not.toHaveBeenCalled();
    expect(sentryCaptureMock).not.toHaveBeenCalled();
  });

  it("an answer signed for in the same moment is refused by the database, and that is no fault", async () => {
    rpcMock.mockResolvedValueOnce({ error: { code: "23514", message: "the creator has already signed for the answer to this question" } });
    const res = await submitReviewAnswerAction("item-1", "A", null);
    expect(res).toEqual({ ok: false, error: expect.stringMatching(/already confirmed this answer/) });
    expect(sentryCaptureMock).not.toHaveBeenCalled();
  });

  it("another rule of the database that refuses the answer is a fault, and is reported", async () => {
    rpcMock.mockResolvedValueOnce({ error: { code: "23514", message: "the choice is not one of this question" } });
    const res = await submitReviewAnswerAction("item-1", "A", null);
    expect(res.error).toMatch(/question changed after you opened the page.*not saved/);
    expect(res.error).not.toMatch(/try again/i);
    expect(sentryCaptureMock).toHaveBeenCalledOnce();
  });

  it("writes nothing when it cannot be read whether the answer is confirmed", async () => {
    confirmedMock.mockResolvedValueOnce({ confirmed: false, error: { message: "consents down" } });
    const res = await submitReviewAnswerAction("item-1", "A", null);
    expect(res.error).toMatch(/could not save/i);
    expect(rpcMock).not.toHaveBeenCalled();
    expect(sentryCaptureMock.mock.calls).toEqual([[expect.objectContaining({ message: "consents down" }), { tags: { surface: "review", query: "confirmed_answer" } }]]);
  });

  it("reports a failed question read once, and writes nothing", async () => {
    itemMock.mockResolvedValueOnce({ data: null, error: { message: "read down" } });
    const res = await submitReviewAnswerAction("item-1", "A", null);
    expect(res.error).toMatch(/could not save/i);
    expect(rpcMock).not.toHaveBeenCalled();
    expect(sentryCaptureMock.mock.calls).toEqual([
      [expect.objectContaining({ message: "read down" }), { tags: { surface: "review", query: "review_items" } }],
    ]);
  });

  it("maps an RPC failure to a friendly error and reports it once", async () => {
    rpcMock.mockResolvedValueOnce({ error: { message: "append-only violation" } });
    const res = await submitReviewAnswerAction("item-1", "A", null);
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/could not save/i);
    expect(sentryCaptureMock.mock.calls).toEqual([
      [expect.objectContaining({ message: "append-only violation" }), { tags: { surface: "review", query: "submit_review_answer" } }],
    ]);
  });
});
