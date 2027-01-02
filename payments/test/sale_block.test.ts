import { beforeEach, describe, expect, it, vi } from "vitest";

const reportPaymentFault = vi.hoisted(() => vi.fn());
vi.mock("../src/fault_reporter.ts", () => ({ reportPaymentFault }));
const admin = vi.hoisted(() => ({ client: null as unknown }));
vi.mock("../src/supabase_admin.ts", () => ({
  getSupabaseAdmin: async () => {
    if (admin.client instanceof Error) throw admin.client;
    return admin.client;
  },
}));

import { GLOBAL } from "../src/settings_registry.ts";
import { reportSaleOfBlockedBook, saleBlock } from "../src/sale_block.ts";

type Answer = { data: unknown; error: { message: string; code?: string } | null };
const BOOK = { id: "p-uuid", creator_id: "c-uuid", release_sha256: "ab" };
const asked: Record<string, unknown> = {};

/** A database that answers the product read and the rule; every read must carry a signal. */
function database(product: Answer, rule: Answer = { data: null, error: null }): unknown {
  const signals: unknown[] = [];
  asked.signals = signals;
  const withSignal = <T extends object>(rest: T) => ({ abortSignal: (signal: AbortSignal) => (signals.push(signal), rest) });
  return {
    from: (table: string) => ({
      select: () => ({ eq: (column: string, value: string) => ((asked.product = [table, column, value]), withSignal({ maybeSingle: async () => product })) }),
    }),
    rpc: (name: string, args: unknown) => ((asked.rule = [name, args]), withSignal(Promise.resolve(rule))),
  };
}
const found: Answer = { data: BOOK, error: null };

beforeEach(() => {
  reportPaymentFault.mockReset();
  for (const key of Object.keys(asked)) delete asked[key];
});

describe("saleBlock asks the database's own rule", () => {
  it.each([
    [{ id: "p-uuid" }, ["products", "id", "p-uuid"]],
    [{ store_product_id: "quiet" }, ["products", "store_product_id", "quiet"]],
  ])("by %j", async (key, product) => {
    admin.client = database(found);
    expect(await saleBlock(key)).toEqual({ checked: true, reason: null });
    expect(asked.product).toEqual(product);
    expect(asked.rule).toEqual(["launch_block_reason", { p_product_id: "p-uuid", p_creator_id: "c-uuid", p_release_sha256: "ab" }]);
    expect(asked.signals).toEqual([expect.any(AbortSignal), expect.any(AbortSignal)]);
  });

  it("gives the reason", async () => {
    admin.client = database(found, { data: "creator terms missing", error: null });
    expect(await saleBlock({ id: "p-uuid" })).toEqual({ checked: true, reason: "creator terms missing" });
  });

  it.each<[string, () => unknown, string]>([
    ["no client", () => null, "no database client"],
    ["the client cannot be made", () => new TypeError("import failed"), "TypeError"],
    ["the product read fails", () => database({ data: null, error: { message: "fetch failed" } }), "product read: fetch failed"],
    ["no such product", () => database({ data: null, error: null }), "product not found"],
    ["the rule cannot be asked", () => database(found, { data: null, error: { message: "permission denied", code: "42501" } }), "rule: code 42501"],
    ["the rule answers nonsense", () => database(found, { data: false, error: null }), "unexpected answer of the rule"],
    ["the rule answers an empty text", () => database(found, { data: "", error: null }), "unexpected answer of the rule"],
  ])("never reads a fault as 'may be sold': %s", async (_case, client, fault) => {
    admin.client = client();
    expect(await saleBlock({ id: "p-uuid" })).toEqual({ checked: false, fault });
  });

  it("ends by itself after the time a buyer waits for one read, also with a caller's signal", async () => {
    const own = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(own.signal);
    admin.client = database(found);
    await saleBlock({ id: "p-uuid" }, new AbortController().signal);
    expect(timeout).toHaveBeenCalledExactlyOnceWith(GLOBAL.payments.buyer_db_read_timeout_ms);
    timeout.mockRestore();
    own.abort();
    expect((asked.signals as AbortSignal[]).map((signal) => signal.aborted)).toEqual([true, true]);
  });

  it("ends with the caller's signal", async () => {
    admin.client = database(found);
    const caller = new AbortController();
    await saleBlock({ id: "p-uuid" }, caller.signal);
    const signals = asked.signals as AbortSignal[];
    expect(signals.map((signal) => signal.aborted)).toEqual([false, false]);
    caller.abort();
    expect(signals.map((signal) => signal.aborted)).toEqual([true, true]);
  });
});

describe("a paid sale of a book that may not be sold is told to a person", () => {
  const sale = { saleId: "pay_1", provider: "whop", storeProductId: "quiet" };

  it("says nothing when the book may be sold", async () => {
    admin.client = database(found);
    await reportSaleOfBlockedBook(sale);
    expect(reportPaymentFault).not.toHaveBeenCalled();
  });

  it("names the sale, the book and the reason", async () => {
    admin.client = database(found, { data: "required consents (C1/C2/C3) are not all active", error: null });
    await reportSaleOfBlockedBook(sale);
    expect(reportPaymentFault).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ message: expect.stringMatching(/pay_1.*quiet.*required consents/) }),
      { area: "billing.booking", level: "error", tags: { path: "sold_while_blocked", provider: "whop" } },
    );
  });

  it("says so when it could not check, without the text of the database", async () => {
    admin.client = database({ data: null, error: { message: "row of ann@example.com", code: "57014" } });
    await reportSaleOfBlockedBook(sale);
    const [fault, context] = reportPaymentFault.mock.calls[0]!;
    expect(context).toMatchObject({ level: "warning", tags: { path: "sale_block_unchecked" } });
    expect((fault as Error).message).toMatch(/could not check whether the book may be sold: product read: code 57014$/);
  });
});
