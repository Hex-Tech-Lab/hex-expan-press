import type { SupabaseClient } from "@supabase/supabase-js";
import { describe, expect, it } from "vitest";
import { answerIsConfirmed } from "../confirmed-answer";

type Reply = { data: unknown; error: { message: string } | null };
const C1 = { id: "c1", kind: "C1_data_accuracy", decision: "given", product_id: "p1", supersedes: null, supersedes_ids: null, document_sha256: null };
const GOOD: Record<string, Reply> = {
  review_answers: { data: [{ id: "a1" }], error: null },
  products: { data: { creator_id: "cr1" }, error: null },
  consents: { data: [C1], error: null },
};

/** Every step of a query returns the same chain, which resolves to the table's reply. */
function database(changed: Record<string, Reply> = {}): SupabaseClient {
  const from = (table: string) => {
    const reply = Promise.resolve({ ...GOOD, ...changed }[table]);
    const chain: unknown = new Proxy({}, { get: (_t, step) => (step === "then" ? reply.then.bind(reply) : () => chain) });
    return chain;
  };
  return { from } as unknown as SupabaseClient;
}

describe("an answer the creator has signed for", () => {
  it.each([
    ["answered and signed", {}, true],
    ["answered, not signed", { consents: { data: [], error: null } }, false],
    ["signed, then refused", { consents: { data: [C1, { ...C1, id: "c2", decision: "refused", supersedes: "c1" }], error: null } }, false],
    ["signed for another book", { consents: { data: [{ ...C1, product_id: "p2" }], error: null } }, false],
    ["a new question without an answer", { review_answers: { data: [], error: null } }, false],
  ])("%s", async (_case, changed, confirmed) => {
    expect(await answerIsConfirmed(database(changed), "i1", "p1")).toEqual({ confirmed, error: null });
  });

  it.each(["review_answers", "products", "consents"])("a failed read of %s is an error, never 'not confirmed'", async (table) => {
    const { error } = await answerIsConfirmed(database({ [table]: { data: null, error: { message: `${table} down` } } }), "i1", "p1");
    expect(error?.message).toContain(`${table} down`);
  });
});
