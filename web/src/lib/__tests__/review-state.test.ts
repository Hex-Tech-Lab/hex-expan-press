import type { SupabaseClient } from "@supabase/supabase-js";
import { describe, expect, it } from "vitest";
import type { PortalConsentRow } from "../consent-chain";
import { loadReviewAnswers, loadReviewState, reviewState, type AnswerRow } from "../review-state";

const [T1, T2, T3] = ["10", "11", "12"].map((hour) => `2026-12-31T${hour}:00:00Z`);
const answer = (item_id: string, answered_at: string): AnswerRow => ({ item_id, choice: "A", free_text: null, answered_at });
const item = (id: string, anchor: unknown = { page: 1 }) => ({ id, anchor });
const C1: PortalConsentRow = { id: "c1", kind: "C1_data_accuracy", decision: "given", product_id: "p1", signed_at: T2 };

describe("the state of a book's questions", () => {
  it.each([
    ["nothing answered", [item("a"), item("b")], [], [], { shown: ["a", "b"], withheld: false, open: 2, later: 0 }],
    ["one open", [item("a"), item("b")], [answer("a", T1)], [], { shown: ["a", "b"], withheld: false, open: 1, later: 0 }],
    ["a hidden question does not count", [item("a"), item("x", null)], [answer("a", T1)], [], { shown: ["a"], withheld: false, open: 0, later: 0 }],
    ["only hidden questions", [item("x", null)], [], [], { shown: [], withheld: true, open: 0, later: 0 }],
    ["no questions", [], [], [], { shown: [], withheld: false, open: 0, later: 0 }],
    ["answered, then signed", [item("a")], [answer("a", T1)], [C1], { shown: ["a"], withheld: false, open: 0, later: 0 }],
    ["answered after the signature", [item("a"), item("b")], [answer("b", T3), answer("a", T1)], [C1], { shown: ["a", "b"], withheld: false, open: 0, later: 1 }],
    ["signed for, and a newer one slipped in", [item("a")], [answer("a", T3), answer("a", T1)], [C1], { shown: ["a"], withheld: false, open: 0, later: 0 }],
    ["signature taken back", [item("a")], [answer("a", T3)], [C1, { ...C1, id: "c2", decision: "refused", supersedes: "c1", signed_at: T3 }], { shown: ["a"], withheld: false, open: 0, later: 0 }],
  ])("%s", (_case, items, answers, consents, state) => {
    expect(reviewState(items, answers, consents, "p1")).toEqual(state);
  });
});

/** How many ids each read named. */
const groups: number[] = [];
/** A database with these tables. Every list read is cut to the asked range or limit, as PostgREST does. */
function database(tables: Record<string, unknown[] | null>, down = ""): SupabaseClient {
  const from = (table: string) => {
    let span: [number, number] = [0, Infinity];
    let asked: string[] | null = null;
    const reply = () => (table === down ? { data: null, error: { message: `${table} down` } } : { data: tables[table]?.filter((row) => !asked || asked.includes((row as AnswerRow).item_id)).slice(...span) ?? null, error: null });
    const q = {
      select: () => q, eq: () => q, order: () => q,
      in: (_column: string, ids: string[]) => ((asked = ids), groups.push(ids.length), q),
      limit: (n: number) => ((span = [0, n]), q),
      range: (a: number, b: number) => ((span = [a, b + 1]), q),
      then: (...done: Parameters<Promise<unknown>["then"]>) => Promise.resolve(reply()).then(...done),
    };
    return q;
  };
  return { from } as unknown as SupabaseClient;
}

describe("reading it", () => {
  const many = (n: number) => Array.from({ length: n }, (_, i) => answer(i === n - 1 ? "oldest" : "a", T3));

  it.each([1000, 1001, 5000])("reads %i answers, up to the oldest one", async (n) => {
    const { rows, error } = await loadReviewAnswers(database({ review_answers: many(n) }), ["a", "oldest"]);
    expect([rows.length, rows.at(-1)?.item_id, error]).toEqual([n, "oldest", null]);
  });

  it.each([
    ["the answers cannot be read", { review_items: [item("a")], review_answers: [] }, "review_answers", "review_answers down"],
    ["the questions cannot be read", { review_items: [], review_answers: [] }, "review_items", "review_items down"],
    ["a reply without rows and without an error", { review_items: [item("a")], review_answers: null }, "", "neither rows nor an error"],
    ["the questions come without rows", { review_items: null, review_answers: [] }, "", "neither rows nor an error"],
    ["the list of questions may be cut", { review_items: Array.from({ length: 501 }, (_, i) => item(String(i))), review_answers: [] }, "", "may be cut"],
    ["more answers than the safety cap", { review_items: [item("a")], review_answers: many(5002) }, "", "safety cap"],
  ])("%s: an error, never a state", async (_case, tables, down, message) => {
    const { state, error } = await loadReviewState(database(tables, down), "p1", []);
    expect(state).toBeNull();
    expect(error?.message).toContain(message);
  });

  it("names at most 100 questions in one request, and finds the answers of all", async () => {
    const ids = Array.from({ length: 250 }, (_, i) => `q${i}`);
    groups.length = 0;
    const { rows, error } = await loadReviewAnswers(database({ review_answers: ids.map((id) => answer(id, T1)) }), ids);
    expect([rows.length, error, groups]).toEqual([250, null, [100, 100, 50]]);
  });

  it("a book without questions asks for no answers", async () => {
    expect(await loadReviewState(database({ review_items: [] }, "review_answers"), "p1", [])).toMatchObject({ state: { open: 0, withheld: false }, error: null });
  });
});
