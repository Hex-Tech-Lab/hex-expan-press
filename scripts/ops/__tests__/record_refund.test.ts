import { readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({ admin: vi.fn(), salesFile: `${process.env.TMPDIR ?? "/tmp"}/refund-test-sales-${process.pid}.jsonl` }));
vi.mock("../../../payments/src/supabase_admin.ts", () => ({ getSupabaseAdmin: m.admin }));
// The ledger takes the path of its local file from the settings once, when it is loaded.
vi.mock("../../../payments/src/settings_registry.ts", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../../payments/src/settings_registry.ts")>();
  return { ...real, GLOBAL: { ...real.GLOBAL, paths: { ...real.GLOBAL.paths, sales_ledger: m.salesFile } } };
});

import { parseRefundArgs, recordRefund, runCli } from "../record_refund.ts";

const REF = "abcdefghij";
const SALE_ID = "pay_1";
const MARKED_AT = "2026-12-27T08:55:00.000Z";
const APPLY = { provider: "whop", saleId: SALE_ID, apply: true, database: REF };
const DRY = { provider: "whop", saleId: SALE_ID, apply: false };
type Row = Record<string, unknown>;
let tables: { orders: Row[]; audit_log: Row[] };
let failing: { table: string; verb: "select" | "insert" } | null;
let dropWrites: boolean;
let loseAnswer: boolean;

/** Two tables behind the calls the ledger makes: a select with equal filters, an update that finds no row, and an insert. */
function client() {
  return {
    from: (table: "orders" | "audit_log") => {
      const error = (verb: string) => (failing?.table === table && failing.verb === verb ? { message: "db down", code: "08006" } : null);
      const filters: Array<[string, unknown]> = [];
      const chain = {
        eq: (column: string, value: unknown) => (filters.push([column, value]), chain),
        abortSignal: () => chain,
        maybeSingle: async () => {
          if (error("select")) return { data: null, error: error("select") };
          const hits = tables[table].filter((row) => filters.every(([column, value]) => row[column] === value));
          return { data: hits[0] ?? null, error: null };
        },
      };
      return {
        select: () => chain,
        update: () => ({ eq: function () { return this; }, lte: function () { return this; }, select: async () => ({ data: [], error: null }) }),
        insert: async (row: Row) => {
          if (error("insert")) return { error: error("insert") };
          if (!dropWrites) tables[table] = [...tables[table], row];
          if (loseAnswer) return { error: { message: "connection lost" } };
          return { error: null };
        },
      };
    },
  };
}

const sale = (over: Row = {}): Row => ({
  provider: "whop", sale_id: SALE_ID, event_type: "sale", product_id: "p1", creator_id: "c1", amount_usd: "9.00", creator_split_pct: "50", creator_split_usd: "4.50",
  our_split_usd: "4.50", currency: "usd", occurred_at: "2026-12-26T23:57:09.000Z", email_hash: "a".repeat(64), ...over,
});
const mark = (provider = "whop", saleId = SALE_ID): Row => ({ event: "SALE_REFUNDED", idempotency_key: `SALE_REFUNDED:${provider}:${saleId}`, at: MARKED_AT });
const refunds = () => tables.orders.filter((row) => row.event_type === "refund");
const leftovers = () => readdirSync(tmpdir()).filter((name) => name.startsWith("record-refund-"));

beforeEach(() => {
  tables = { orders: [sale()], audit_log: [mark()] };
  failing = null;
  dropWrites = false;
  loseAnswer = false;
  m.admin.mockReset().mockImplementation(async () => client());
  vi.stubEnv("SUPABASE_URL", `https://${REF}.supabase.co`);
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  expect(leftovers()).toEqual([]);
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("record_refund arguments", () => {
  it.each<[string[], unknown]>([
    [["whop", SALE_ID], DRY],
    [["whop", SALE_ID, "--apply", "--database", REF], APPLY],
    [[], null],
    [["whop"], null],
    [["nobody", SALE_ID], null],
    [["toString", SALE_ID], null],
    [["whop", "--apply"], null],
    [["whop", "pay_1 or 1=1"], null],
    [["whop", SALE_ID, "--apply"], null],
    [["whop", SALE_ID, "--aply", "--database", REF], null],
    [["whop", SALE_ID, "--apply", "--database", REF.toUpperCase()], null],
    [["whop", SALE_ID, "--apply", "--database", REF, "extra"], null],
  ])("%j", (argv, parsed) => expect(parseRefundArgs(argv)).toEqual(parsed));
});

describe("recordRefund", () => {
  it("books the full reversal once, dated when the refund was marked", async () => {
    await expect(recordRefund(APPLY)).resolves.toBe(`the refund of whop sale ${SALE_ID} of 9.00 USD is booked in ${REF}.`);
    expect(refunds()).toEqual([expect.objectContaining({ provider: "whop", sale_id: SALE_ID, product_id: "p1", amount_usd: 9, creator_split_usd: -4.5, our_split_usd: -4.5, occurred_at: MARKED_AT })]);
    await expect(recordRefund(APPLY)).resolves.toContain("already booked");
    expect(refunds()).toHaveLength(1);
    expect(tables.orders).toHaveLength(2);
  });

  it("shows the refund that is already booked, not the sale", async () => {
    tables.orders.push(sale({ event_type: "refund", amount_usd: "5.00", occurred_at: "2026-12-27T07:00:00.000Z" }));
    await expect(recordRefund(DRY)).resolves.toBe(`the refund of whop sale ${SALE_ID} of 5.00 USD is already booked in ${REF}, dated 2026-12-27T07:00:00.000Z.`);
  });

  it("names the currency of the sale", async () => {
    tables.orders = [sale({ currency: "eur" })];
    await expect(recordRefund(DRY)).resolves.toContain("of 9.00 EUR");
  });

  it("does not say that nothing was booked when the answer of the database is lost", async () => {
    loseAnswer = true;
    await expect(recordRefund(APPLY)).rejects.toThrow(/may be booked or not: .*connection lost. Run it again without --apply to see/);
    await expect(recordRefund(DRY)).resolves.toContain("already booked");
  });

  it("changes nothing in a dry run", async () => {
    await expect(recordRefund(DRY)).resolves.toContain("Dry run: nothing was changed");
    expect(refunds()).toEqual([]);
  });

  it.each<[string, () => void, RegExp]>([
    ["no mark", () => (tables.audit_log = []), /has no mark SALE_REFUNDED/],
    ["the mark of another provider", () => (tables.audit_log = [mark("paddle")]), /has no mark SALE_REFUNDED/],
    ["the mark of another sale", () => (tables.audit_log = [mark("whop", "pay_2")]), /has no mark SALE_REFUNDED/],
    ["another event under the key of the mark", () => (tables.audit_log = [{ ...mark(), event: "SALE_REFUND_PART" }]), /has no mark SALE_REFUNDED/],
    ["no such sale", () => (tables.orders = [sale({ sale_id: "pay_2" })]), /no whop sale pay_1/],
    ["the sale at another provider", () => (tables.orders = [sale({ provider: "paddle" })]), /no whop sale pay_1/],
    ["another database than the one named", () => vi.stubEnv("SUPABASE_URL", "https://other.supabase.co"), /is not the configured database other/],
    ["no database address", () => vi.stubEnv("SUPABASE_URL", "http://127.0.0.1:1"), /not a Supabase project address/],
    ["no key", () => m.admin.mockResolvedValue(null), /SUPABASE_SECRET_KEY is not set/],
    ["a sale lookup that fails", () => (failing = { table: "orders", verb: "select" }), /code 08006/],
    ["a mark lookup that fails", () => (failing = { table: "audit_log", verb: "select" }), /code 08006/],
    ["a write that fails", () => (failing = { table: "orders", verb: "insert" }), /code 08006/],
    ["a write that left no row", () => (dropWrites = true), /not in the database after the write/],
  ])("books nothing with %s", async (_case, arrange, reason) => {
    arrange();
    await expect(recordRefund(APPLY)).rejects.toThrow(reason);
    expect(refunds()).toEqual([]);
  });

  it("does not trust, or touch, the sales file of this computer", async () => {
    const local = `${JSON.stringify({ ...sale(), amount_usd: 9, creator_split_usd: 4.5, our_split_usd: 4.5, creator_split_pct: 50, ts: MARKED_AT })}\n`;
    writeFileSync(m.salesFile, local);
    try {
      tables.orders = [];
      await expect(recordRefund(APPLY)).rejects.toThrow(/no whop sale/);
      tables.orders = [sale()];
      await recordRefund(APPLY);
      expect(readFileSync(m.salesFile, "utf8")).toBe(local);
    } finally {
      rmSync(m.salesFile);
    }
  });
});

describe("record_refund exit codes", () => {
  it.each<[string, string[], () => void, number]>([
    ["booked", ["whop", SALE_ID, "--apply", "--database", REF], () => {}, 0],
    ["dry run", ["whop", SALE_ID], () => {}, 0],
    ["refused", ["whop", SALE_ID], () => (tables.audit_log = []), 1],
    ["wrong arguments", ["whop"], () => {}, 2],
  ])("%s", async (_case, argv, arrange, code) => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    arrange();
    expect(await runCli(argv)).toBe(code);
  });
});
