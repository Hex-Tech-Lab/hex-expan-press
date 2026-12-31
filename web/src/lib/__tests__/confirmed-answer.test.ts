import type { SupabaseClient } from "@supabase/supabase-js";
import { describe, expect, it } from "vitest";
import { answerIsConfirmed, answersConfirmedAt, isSignedFor } from "../confirmed-answer";

type Row = Record<string, unknown>;
const T1 = "2026-12-31T10:00:00Z";
const T2 = "2026-12-31T11:00:00Z";
const T3 = "2026-12-31T12:00:00Z";
const C1 = { id: "c1", kind: "C1_data_accuracy", decision: "given", creator_id: "cr1", product_id: "p1", supersedes: null, supersedes_ids: null, document_sha256: null, signed_at: T2 };
const TABLES: Record<string, Row[]> = {
  review_answers: [{ item_id: "i1", answered_at: T1 }, { item_id: "i3", answered_at: T3 }, { item_id: "i4", answered_at: T1 }, { item_id: "i4", answered_at: T3 }],
  products: [{ id: "p1", creator_id: "cr1" }, { id: "p2", creator_id: "cr2" }],
  consents: [C1, { ...C1, id: "other", creator_id: "cr2", product_id: "p2" }],
};

/** Filters like the database, so a filter that is left out changes the answer. */
function database(changed: Record<string, Row[]> = {}, down = ""): SupabaseClient {
  const from = (table: string) => {
    const content = { ...TABLES, ...changed }[table];
    let rows = [...(content ?? [])];
    const reply = () => (table === down ? { data: null, error: { message: `${table} down` } } : { data: content === null ? null : rows, error: null });
    const q = {
      select: () => q,
      eq: (column: string, value: unknown) => ((rows = rows.filter((r) => r[column] === value)), q),
      in: (column: string, values: unknown[]) => ((rows = rows.filter((r) => values.includes(r[column]))), q),
      order: (column: string, { ascending }: { ascending: boolean }) => ((rows = [...rows].sort((a, b) => (ascending ? 1 : -1) * String(a[column]).localeCompare(String(b[column])))), q),
      limit: (n: number) => ((rows = rows.slice(0, n)), q),
      range: async () => reply(),
      maybeSingle: async () => ({ ...reply(), data: reply().data?.[0] ?? null }),
      then: (...done: Parameters<Promise<unknown>["then"]>) => Promise.resolve(reply()).then(...done),
    };
    return q;
  };
  return { from } as unknown as SupabaseClient;
}

describe("an answer the creator has signed for", () => {
  it.each([
    ["given before the signature", "i1", {}, true],
    ["a question without an answer", "i2", {}, false],
    ["given after the signature", "i3", {}, false],
    ["signed for, and a newer one slipped in: it stays closed", "i4", {}, true],
    ["no signature", "i1", { consents: [] }, false],
    ["signature of another book only", "i1", { consents: [{ ...C1, product_id: "p2" }] }, false],
    ["signature taken back", "i1", { consents: [C1, { ...C1, id: "c2", decision: "refused", supersedes: "c1", signed_at: T3 }] }, false],
  ])("%s", async (_case, item, changed, confirmed) => {
    expect(await answerIsConfirmed(database(changed), item, "p1")).toEqual({ confirmed, error: null });
  });

  it.each(["review_answers", "products", "consents"])("a failed read of %s is an error, never 'not confirmed'", async (table) => {
    const { error } = await answerIsConfirmed(database({}, table), "i1", "p1");
    expect(error?.message).toContain(`${table} down`);
  });

  it("a reply with neither rows nor an error is an error too", async () => {
    const { error } = await answerIsConfirmed(database({ review_answers: null as unknown as Row[] }), "i1", "p1");
    expect(error?.message).toContain("neither rows nor an error");
  });

  it.each([
    ["2026-12-31T10:00:00.1231+00:00", "2026-12-31T10:00:00.1239+00:00", false],
    ["2026-12-31T10:00:00.123100+00:00", "2026-12-31T10:00:00.123099+00:00", true],
    ["2026-12-31T10:00:00.12345+00:00", "2026-12-31T10:00:00.12345+00:00", true],
    ["2026-12-31T10:00:00+00:00", "2026-12-31T10:00:00.000001+00:00", false],
  ])("times are compared as in the database, to the microsecond: signed %s, answered %s", (signed_at, answered_at, signedFor) => {
    expect(isSignedFor(answered_at, answersConfirmedAt([{ ...C1, signed_at }], "p1"))).toBe(signedFor);
  });

  it("a time that cannot be read closes the answer", () => {
    expect(answersConfirmedAt([{ ...C1, signed_at: "?" }], "p1")).toBe(Infinity);
    expect(isSignedFor(null, Date.parse(T2))).toBe(true);
    expect(isSignedFor(null, null)).toBe(false);
  });
});
