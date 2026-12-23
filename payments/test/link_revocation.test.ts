import { beforeEach, describe, expect, it, vi } from "vitest";

const getSupabaseAdmin = vi.hoisted(() => vi.fn());
const reportPaymentFault = vi.hoisted(() => vi.fn());
vi.mock("../src/supabase_admin.ts", () => ({ getSupabaseAdmin }));
vi.mock("../src/fault_reporter.ts", () => ({ reportPaymentFault }));

import { isFullRefund, revokeDownloadLinks } from "../src/link_revocation.ts";

type Row = Record<string, unknown>;
type Tables = { download_events: Row[]; payment_sale_snapshots: Row[]; orders: Row[]; audit_log: Row[] };

/** In-memory tables that apply the filters the module sends. `failing` names a table whose query returns an error. */
function fakeDb(tables: Tables, failing?: keyof Tables) {
  getSupabaseAdmin.mockResolvedValue({
    from: (table: keyof Tables) => {
      const filters: Array<(r: Row) => boolean> = [];
      let patch: Row | null = null;
      const run = () => {
        if (table === failing) return { data: null, error: { message: "down" } };
        const hit = tables[table].filter((r) => filters.every((f) => f(r)));
        if (patch) for (const r of hit) Object.assign(r, patch);
        return { data: hit, error: null };
      };
      const q = {
        select: () => q,
        limit: () => q,
        abortSignal: () => q,
        update: (p: Row) => ((patch = p), q),
        upsert: (r: Row) => (table === failing || tables[table].push(r), q),
        eq: (k: string, v: unknown) => (filters.push((r) => r[k] === v), q),
        neq: (k: string, v: unknown) => (filters.push((r) => r[k] !== v), q),
        gt: (k: string, v: string) => (filters.push((r) => String(r[k]) > v), q),
        maybeSingle: async () => {
          const { data, error } = run();
          return { data: data?.[0] ?? null, error };
        },
        then: (ok: (v: unknown) => unknown, bad: (e: unknown) => unknown) => Promise.resolve(run()).then(ok, bad),
      };
      return q;
    },
  });
}

const FUTURE = "2999-01-01T00:00:00.000Z";
const PAST = "2020-01-01T00:00:00.000Z";
const link = (over: Row = {}): Row => ({ id: 1, sale_id: "pay_1", event_type: "link_issued", expires_at: FUTURE, ...over });
// A 9.00 USD book with 1.26 USD tax. The buyer paid 9.50 EUR in all.
const PAID = { provider: "whop", sale_id: "pay_1", total_usd: "10.26", presentment_currency: "EUR", presentment_total: "9.500" };
const tables = (links: Row[], over: Partial<Tables> = {}): Tables => ({ download_events: links, payment_sale_snapshots: [PAID], orders: [{ provider: "whop", sale_id: "pay_1" }], audit_log: [], ...over });
const NOTICE = { providerName: "whop", saleId: "pay_1" };
const usd = (amount: number) => ({ amount, currency: "usd" });
const active = (r: Row) => Date.parse(String(r.expires_at)) > Date.now();

describe("revokeDownloadLinks", () => {
  beforeEach(() => vi.clearAllMocks());

  it("ends every active link of the refunded sale, touches nothing else, and is harmless when repeated", async () => {
    const links = [link(), link({ id: 2 }), link({ sale_id: "pay_2" }), link({ event_type: "download_completed" }), link({ expires_at: PAST })];
    fakeDb(tables(links));
    expect(await revokeDownloadLinks({ ...NOTICE, refunded: usd(10.26) })).toBe("revoked");
    expect(links.map(active)).toEqual([false, false, true, true, false]);
    expect(links[4].expires_at).toBe(PAST);
    expect(await revokeDownloadLinks({ ...NOTICE, refunded: usd(10.26) })).toBe("no_active_link");
    expect(reportPaymentFault).not.toHaveBeenCalled();
  });

  it.each([
    ["all of it with tax", usd(10.26), "revoked"],
    ["the price without the tax", usd(9), "partial_refund"],
    ["all of it in the buyer's currency", { amount: 9.5, currency: "eur" }, "revoked"],
    ["part of it in the buyer's currency", { amount: 9.49, currency: "EUR" }, "partial_refund"],
    ["a currency the sale never used", { amount: 500, currency: "egp" }, "amount_unverified"],
    ["no amount", undefined, "amount_unverified"],
    ["an amount the ledger already checked", "full" as const, "revoked"],
  ])("refund of %s", async (_name, refunded, want) => {
    const links = [link()];
    const db = tables(links);
    fakeDb(db);
    expect(await revokeDownloadLinks({ ...NOTICE, refunded })).toBe(want);
    // Only a full refund marks the sale: a partial or unclear one must leave later downloads working.
    expect(db.audit_log).toHaveLength(want === "revoked" ? 1 : 0);
    expect(active(links[0])).toBe(want !== "revoked");
    // A link kept because nothing could be compared needs a person, so it is reported. A partial refund is normal.
    expect(reportPaymentFault).toHaveBeenCalledTimes(want === "amount_unverified" ? 1 : 0);
  });

  it("keeps the link and reports it when the sale has no recorded total or its id belongs to two providers", async () => {
    const links = [link()];
    fakeDb(tables(links, { payment_sale_snapshots: [] }));
    expect(await revokeDownloadLinks({ ...NOTICE, refunded: usd(10.26) })).toBe("amount_unverified");
    fakeDb(tables(links, { orders: [{ provider: "whop", sale_id: "pay_1" }, { provider: "paddle", sale_id: "pay_1" }] }));
    expect(await revokeDownloadLinks({ ...NOTICE, refunded: "full" })).toBe("ambiguous_sale");
    expect(active(links[0])).toBe(true);
    expect(reportPaymentFault).toHaveBeenCalledTimes(2);
  });

  it.each(["payment_sale_snapshots", "orders", "audit_log", "download_events"] as const)("throws when %s cannot be read or written, so the provider retries", async (table) => {
    fakeDb(tables([link()]), table);
    await expect(revokeDownloadLinks({ ...NOTICE, refunded: usd(10.26) })).rejects.toThrow("down");
  });

  it("throws without a database client", async () => {
    getSupabaseAdmin.mockResolvedValue(null);
    await expect(revokeDownloadLinks({ ...NOTICE, refunded: "full" })).rejects.toThrow("client unavailable");
  });

  it("is not fooled by float noise", () => {
    expect(isFullRefund(usd(0.1 + 0.2), { total_usd: "0.30", presentment_currency: null, presentment_total: null })).toBe(true);
  });
});
