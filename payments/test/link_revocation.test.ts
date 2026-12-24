import { beforeEach, describe, expect, it, vi } from "vitest";

const getSupabaseAdmin = vi.hoisted(() => vi.fn());
const reportPaymentFault = vi.hoisted(() => vi.fn());
vi.mock("../src/supabase_admin.ts", () => ({ getSupabaseAdmin }));
vi.mock("../src/fault_reporter.ts", () => ({ reportPaymentFault }));

import { applyRecordedRefunds, isFullRefund, revokeDownloadLinks } from "../src/link_revocation.ts";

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
        upsert: (r: Row) => {
          // on conflict (idempotency_key) do nothing
          if (table !== failing && !tables[table].some((x) => x.idempotency_key !== undefined && x.idempotency_key === r.idempotency_key)) tables[table].push(r);
          return q;
        },
        eq: (k: string, v: unknown) => {
          const [column, key] = k.split("->>");
          filters.push((r) => (key ? (r[column] as Row)?.[key] : r[column]) === v);
          return q;
        },
        in: (k: string, vs: readonly unknown[]) => (filters.push((r) => vs.includes(r[k])), q),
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
    ["the price without the tax, in dollars only, on a euro sale", usd(9), "amount_unverified"],
    ["all of it, worth less in dollars on the refund day", { ...usd(10.1), original: { amount: 9.5, currency: "eur" } }, "revoked"],
    ["part of it, worth more in dollars on the refund day", { ...usd(10.3), original: { amount: 9.4, currency: "eur" } }, "partial_refund"],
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
    expect(isFullRefund([usd(0.1), usd(0.2)], { total_usd: "0.30", presentment_currency: null, presentment_total: null })).toBe(true);
  });
});

describe("a refund that comes in parts, or before its sale", () => {
  const DOLLARS = { provider: "whop", sale_id: "pay_1", total_usd: "20.00", presentment_currency: null, presentment_total: null };
  const part = (refundId: string, amount: number, saleId = "pay_1") => ({ providerName: "whop", saleId, refundId, refunded: usd(amount) });
  const marks = (db: Tables) => db.audit_log.filter((r) => r.event === "SALE_REFUNDED");
  beforeEach(() => vi.clearAllMocks());

  it("keeps the link after the first half and ends it after the second", async () => {
    const links = [link()];
    const db = tables(links, { payment_sale_snapshots: [DOLLARS] });
    fakeDb(db);
    expect(await revokeDownloadLinks(part("rf_1", 10))).toBe("partial_refund");
    expect(active(links[0])).toBe(true);
    expect(await revokeDownloadLinks(part("rf_2", 10))).toBe("revoked");
    expect(marks(db)).toHaveLength(1);
    expect(reportPaymentFault).not.toHaveBeenCalled();
  });

  it("counts one refund once, however often its notice arrives, and never another sale's refund", async () => {
    const links = [link()];
    fakeDb(tables(links, { payment_sale_snapshots: [DOLLARS] }));
    for (const notice of [part("rf_1", 10), part("rf_1", 10), part("rf_1", 10)]) expect(await revokeDownloadLinks(notice)).toBe("partial_refund");
    await revokeDownloadLinks(part("rf_9", 10, "pay_2"));
    expect(await revokeDownloadLinks(part("rf_1", 10))).toBe("partial_refund");
    expect(active(links[0])).toBe(true);
  });

  it("never adds two currencies together", () => {
    // Half in dollars plus half in euros looks like all of it, but the dollar half may be worth less in euros on the refund day.
    expect(isFullRefund([usd(5.13), { amount: 4.75, currency: "eur" }], PAID)).toBeNull();
    expect(isFullRefund([usd(5), { ...usd(6.25), original: { amount: 4.75, currency: "eur" } }], PAID)).toBeNull();
    expect(isFullRefund([usd(1), { amount: 9.5, currency: "eur" }], PAID)).toBe(true);
    expect(isFullRefund([{ amount: 4.75, currency: "eur" }, { amount: 1, currency: "egp" }], PAID)).toBeNull();
  });

  it("a part in an unknown currency cannot undo a sale the other parts already cover", () => {
    expect(isFullRefund([{ amount: 9.5, currency: "eur" }, { amount: 1, currency: "egp" }], PAID)).toBe(true);
  });

  it("stays open when the sale was in another currency but its total in that currency is not known", () => {
    const noTotal = { ...PAID, presentment_total: null };
    expect(isFullRefund([usd(9)], noTotal)).toBeNull();
    expect(isFullRefund([{ amount: 9.5, currency: "eur" }], noTotal)).toBeNull();
    expect(isFullRefund([usd(10.26)], noTotal)).toBe(true);
  });

  it("remembers a refund whose amount could not be read, so a later partial refund is not taken for the whole story", async () => {
    const links = [link()];
    fakeDb(tables(links, { payment_sale_snapshots: [DOLLARS] }));
    expect(await revokeDownloadLinks({ ...part("rf_1", 0), refunded: undefined })).toBe("amount_unverified");
    expect(await revokeDownloadLinks(part("rf_2", 5))).toBe("amount_unverified");
    expect(active(links[0])).toBe(true);
  });

  it.each([["first", 0], ["last", 1]])("uses the clearest notice of one refund, when it comes %s", async (_name, at) => {
    const links = [link()];
    const db = tables(links);
    fakeDb(db);
    const notices: Array<Parameters<typeof revokeDownloadLinks>[0]> = [{ ...part("rf_1", 0), refunded: undefined }, part("rf_1", 10.1)];
    notices.splice(at * 2, 0, { ...part("rf_1", 0), refunded: { ...usd(10.1), original: { amount: 9.5, currency: "eur" } } });
    for (const notice of notices) await revokeDownloadLinks(notice);
    expect(marks(db)).toHaveLength(1);
    expect(active(links[0])).toBe(false);
  });

  it.each([[12, 8], [8, 12]])("of two different amounts for one refund (%s, then %s), counts the smaller once and reports the open result", async (first, second) => {
    fakeDb(tables([link()], { payment_sale_snapshots: [DOLLARS] }));
    expect(await revokeDownloadLinks(part("rf_1", first))).toBe("partial_refund");
    expect(reportPaymentFault).not.toHaveBeenCalled();
    expect(await revokeDownloadLinks(part("rf_1", second))).toBe("amount_unverified");
    expect(await revokeDownloadLinks(part("rf_2", 11.99))).toBe("amount_unverified");
    expect(reportPaymentFault).toHaveBeenCalledTimes(2);
    expect(await revokeDownloadLinks(part("rf_3", 0.01))).toBe("revoked");
  });

  const euros = (amount: number, dollars: number) => ({ ...part("rf_1", 0), refunded: { ...usd(dollars), original: { amount, currency: "eur" } } });
  const row = (n: { refunded: unknown }, i: number): Row => ({ event: "SALE_REFUND_PART", idempotency_key: `k${i}`, details: { provider: "whop", sale_id: "pay_1", refund_id: "rf_1", refunded: n.refunded } });
  const UNRECORDED = { ...PAID, presentment_currency: null, presentment_total: null };

  it.each([
    ["two notices that name different euros stay open", PAID, [euros(4.7, 5.1), euros(4.75, 5.1)], "amount_unverified"],
    ["a third notice that agrees with the smaller one does not settle it", PAID, [euros(4.7, 5.1), euros(4.75, 5.1), euros(4.7, 5.2)], "amount_unverified"],
    ["a clearer notice settles two that differ", PAID, [part("rf_1", 3), part("rf_1", 2), euros(4.75, 5)], "partial_refund"],
    ["equal euros with other dollars on a sale with no recorded currency", UNRECORDED, [euros(9.4, 10.26), euros(9.4, 10.2)], "amount_unverified"],
    ["dollars that cover the sale against fewer pounds", DOLLARS, [part("rf_1", 20), { ...part("rf_1", 0), refunded: { amount: 16, currency: "gbp" } }], "amount_unverified"],
    ["fewer dollars that cover the sale against more pounds", DOLLARS, [part("rf_1", 20), { ...part("rf_1", 0), refunded: { amount: 25, currency: "gbp" } }], "amount_unverified"],
    ["euros that cover the sale against more pounds", PAID, [euros(9.5, 10.26), { ...part("rf_1", 0), refunded: { ...usd(10.26), original: { amount: 12, currency: "gbp" } } }], "amount_unverified"],
    ["a third notice does not settle two currencies", PAID, [euros(9.5, 10.26), { ...part("rf_1", 0), refunded: { ...usd(10.26), original: { amount: 12, currency: "gbp" } } }, euros(9.5, 10.26)], "amount_unverified"],
    ["equal numbers in dollars and in pounds", UNRECORDED, [part("rf_1", 10.26), { ...part("rf_1", 0), refunded: { amount: 10.26, currency: "gbp" } }], "amount_unverified"],
    ["equal euros settled in dollars and in pounds", UNRECORDED, [euros(9.4, 10.26), { ...part("rf_1", 0), refunded: { amount: 10.26, currency: "gbp", original: { amount: 9.4, currency: "eur" } } }], "amount_unverified"],
  ] as const)("%s, whatever order the rows come in", async (_name, sale, notices, result) => {
    for (const order of [[...notices], [...notices].reverse()]) {
      const db = tables([link()], { payment_sale_snapshots: [sale], audit_log: order.map(row) });
      fakeDb(db);
      await applyRecordedRefunds("whop", "pay_1");
      expect(marks(db)).toHaveLength(0);
      expect(reportPaymentFault).toHaveBeenCalledTimes(result === "amount_unverified" ? 1 : 0);
      vi.clearAllMocks();
    }
  });

  it.each(["gbp", "egp"])("a refund in %s on a sale with no recorded currency stays open too", (currency) => {
    expect(isFullRefund([{ ...usd(10.2), original: { amount: 8, currency } }], UNRECORDED)).toBeNull();
  });

  it("a sale already marked as refunded in full stays marked when a later notice names less, which is reported as such", async () => {
    const links = [link()];
    const db = tables(links, { payment_sale_snapshots: [DOLLARS] });
    fakeDb(db);
    expect(await revokeDownloadLinks(part("rf_1", 20))).toBe("revoked");
    expect(await revokeDownloadLinks(part("rf_1", 20))).toBe("no_active_link");
    expect(reportPaymentFault).not.toHaveBeenCalled();
    expect(await revokeDownloadLinks(part("rf_1", 19.9))).toBe("no_active_link");
    expect(await revokeDownloadLinks({ ...part("rf_1", 0), refunded: { ...usd(9), original: usd(9) } })).toBe("no_active_link");
    expect(marks(db)).toHaveLength(1);
    expect(active(links[0])).toBe(false);
    expect(reportPaymentFault.mock.calls.map(([, context]) => context.tags.path)).toEqual(["refund_mark_contradicted", "refund_mark_contradicted"]);
  });

  it("another provider's mark on the same sale id does not count as this provider's", async () => {
    const db = tables([link()], { payment_sale_snapshots: [DOLLARS, { ...DOLLARS, provider: "paddle" }] });
    fakeDb(db);
    await revokeDownloadLinks(part("rf_1", 20));
    db.orders.push({ provider: "paddle", sale_id: "pay_1" });
    expect(await revokeDownloadLinks({ ...part("rf_2", 20), providerName: "paddle" })).toBe("ambiguous_sale");
  });

  it("a sale already marked keeps every link and is reported once another provider has sold under the same id", async () => {
    const links = [link()];
    const db = tables(links, { payment_sale_snapshots: [DOLLARS] });
    fakeDb(db);
    expect(await revokeDownloadLinks(part("rf_1", 20))).toBe("revoked");
    db.orders.push({ provider: "paddle", sale_id: "pay_1" });
    links.push(link({ id: 2 }));
    expect(await revokeDownloadLinks(part("rf_1", 20))).toBe("ambiguous_sale");
    expect(active(links[1])).toBe(true);
    expect(reportPaymentFault).toHaveBeenCalledTimes(1);
  });

  it("the same money at another dollar rate is not a disagreement", async () => {
    fakeDb(tables([link()]));
    const half = (dollars: number) => ({ ...part("rf_1", 0), refunded: { ...usd(dollars), original: { amount: 4.75, currency: "eur" } } });
    expect(await revokeDownloadLinks(half(5.1))).toBe("partial_refund");
    expect(await revokeDownloadLinks(half(5.2))).toBe("partial_refund");
  });

  it("reports a refund in another currency on a sale whose own currency was not recorded, and keeps the link", async () => {
    const links = [link()];
    fakeDb(tables(links, { payment_sale_snapshots: [{ ...PAID, presentment_currency: null, presentment_total: null }] }));
    // All 9.50 EUR went back, worth 10.20 USD on the refund day; the sale was 10.26 USD.
    expect(await revokeDownloadLinks({ ...part("rf_1", 0), refunded: { ...usd(10.2), original: { amount: 9.5, currency: "eur" } } })).toBe("amount_unverified");
    expect(active(links[0])).toBe(true);
    expect(reportPaymentFault).toHaveBeenCalledTimes(1);
  });

  it("a refund that arrives first is kept, and marks the sale once the sale is recorded", async () => {
    const db = tables([], { payment_sale_snapshots: [] });
    fakeDb(db);
    expect(await revokeDownloadLinks(part("rf_1", 20))).toBe("amount_unverified");
    expect(marks(db)).toHaveLength(0);
    db.payment_sale_snapshots.push(DOLLARS);
    await applyRecordedRefunds("whop", "pay_1");
    expect(marks(db)).toHaveLength(1);
  });

  it("recording a sale with no refund, or a partial one, marks nothing and reports nothing", async () => {
    const db = tables([], { payment_sale_snapshots: [DOLLARS] });
    fakeDb(db);
    await applyRecordedRefunds("whop", "pay_1");
    await revokeDownloadLinks(part("rf_1", 5));
    await applyRecordedRefunds("whop", "pay_1");
    expect(marks(db)).toHaveLength(0);
    expect(reportPaymentFault).not.toHaveBeenCalled();
  });

  it("throws when the recorded refunds cannot be read, so the sale is retried and no link goes out", async () => {
    fakeDb(tables([], { payment_sale_snapshots: [DOLLARS] }), "audit_log");
    await expect(applyRecordedRefunds("whop", "pay_1")).rejects.toThrow("down");
  });
});
