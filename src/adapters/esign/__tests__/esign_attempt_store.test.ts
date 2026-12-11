// The attempt store's pending-only guard: a transition applies only to a row that is still 'pending'.
// Without this guard a late or repeated outcome write could overwrite a settled attempt, and the at-most-once record would lose its truth.
import { describe, it, expect, vi, beforeEach } from "vitest";

const db = vi.hoisted(() => {
  const calls: Array<{ method: string; args: unknown[] }> = [];
  const result: { current: { data: unknown; error: unknown } } = { current: { data: [], error: null } };
  const client: Record<string, unknown> = {};
  const link = (method: string) => (...args: unknown[]) => {
    calls.push({ method, args });
    return client;
  };
  client.from = (...args: unknown[]) => {
    calls.push({ method: "from", args });
    return client;
  };
  client.update = link("update");
  client.eq = link("eq");
  client.select = async (...args: unknown[]) => {
    calls.push({ method: "select", args });
    return result.current;
  };
  return { calls, result, client };
});

vi.mock("../../../../payments/src/supabase_admin.ts", () => ({
  getSupabaseAdmin: async () => db.client,
}));

import { SupabaseEsignCreateAttemptStore } from "../esign_attempt_store.ts";

const store = new SupabaseEsignCreateAttemptStore();

const TRANSITIONS: Array<[string, () => Promise<void>, string]> = [
  ["markCreated", () => store.markCreated("attempt_1", "sr_1"), "created"],
  ["markNotCreated", () => store.markNotCreated("attempt_1", "reason"), "not_created"],
  ["markUnresolved", () => store.markUnresolved("attempt_1", "reason"), "unresolved"],
];

describe("SupabaseEsignCreateAttemptStore: only a pending attempt can move", () => {
  beforeEach(() => {
    db.calls.length = 0;
    db.result.current = { data: [{ attempt_id: "attempt_1" }], error: null };
  });

  it.each(TRANSITIONS)("%s updates the table keyed on attempt_id AND status = 'pending'", async (_name, transition, status) => {
    await transition();
    expect(db.calls).toContainEqual({ method: "from", args: ["esign_create_attempts"] });
    const update = db.calls.find((call) => call.method === "update");
    expect((update?.args[0] as { status?: string } | undefined)?.status).toBe(status);
    expect(db.calls).toContainEqual({ method: "eq", args: ["attempt_id", "attempt_1"] });
    expect(db.calls).toContainEqual({ method: "eq", args: ["status", "pending"] });
  });

  it.each(TRANSITIONS)("%s is refused when the row is no longer pending (zero rows matched)", async (_name, transition) => {
    db.result.current = { data: [], error: null };
    await expect(transition()).rejects.toThrow(/esign attempt attempt_1 is not pending/);
  });

  it.each(TRANSITIONS)("%s is refused when more than one row matched, because an attempt id must be unique", async (_name, transition) => {
    db.result.current = { data: [{ attempt_id: "attempt_1" }, { attempt_id: "attempt_1" }], error: null };
    await expect(transition()).rejects.toThrow(/is not pending/);
  });

  it.each(TRANSITIONS)("%s surfaces a database error with its code, never a silent success", async (_name, transition) => {
    db.result.current = { data: null, error: { code: "42501", message: "permission denied" } };
    await expect(transition()).rejects.toThrow("esign attempt update failed (42501): permission denied");
  });
});
