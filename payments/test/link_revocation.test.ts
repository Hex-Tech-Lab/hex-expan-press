import { beforeEach, describe, expect, it, vi } from "vitest";

const findSaleAsync = vi.hoisted(() => vi.fn());
const getSupabaseAdmin = vi.hoisted(() => vi.fn());
vi.mock("../src/ledger.ts", () => ({ findSaleAsync }));
vi.mock("../src/supabase_admin.ts", () => ({ getSupabaseAdmin }));

import { revokeDownloadLinks } from "../src/link_revocation.ts";

type Row = { id: number; sale_id: string; event_type: string; expires_at: string };

/** A small in-memory download_events table that applies the filters the module sends. */
function fakeDb(rows: Row[], error: { message: string } | null = null) {
  const update = vi.fn((patch: Partial<Row>) => {
    const filters: Array<(r: Row) => boolean> = [];
    const q = {
      eq: (k: keyof Row, v: string) => (filters.push((r) => r[k] === v), q),
      gt: (k: keyof Row, v: string) => (filters.push((r) => String(r[k]) > v), q),
      abortSignal: () => q,
      select: async () => {
        if (error) return { data: null, error };
        const hit = rows.filter((r) => filters.every((f) => f(r)));
        for (const r of hit) Object.assign(r, patch);
        return { data: hit.map((r) => ({ id: r.id })), error: null };
      },
    };
    return q;
  });
  getSupabaseAdmin.mockResolvedValue({ from: () => ({ update }) });
  return update;
}

const FUTURE = "2999-01-01T00:00:00.000Z";
const PAST = "2020-01-01T00:00:00.000Z";
const row = (id: number, over: Partial<Row> = {}): Row => ({ id, sale_id: "pay_1", event_type: "link_issued", expires_at: FUTURE, ...over });

describe("revokeDownloadLinks", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    findSaleAsync.mockResolvedValue({ amount_usd: 9 });
  });

  it("ends every active link of the refunded sale and touches nothing else", async () => {
    const rows = [row(1), row(2), row(3, { sale_id: "pay_2" }), row(4, { event_type: "download_completed" }), row(5, { expires_at: PAST })];
    fakeDb(rows);
    expect(await revokeDownloadLinks({ providerName: "whop", saleId: "pay_1", refundedCents: 900 })).toBe("revoked");
    const now = Date.now();
    expect(rows.slice(0, 2).every((r) => Date.parse(r.expires_at) <= now)).toBe(true);
    expect(rows.slice(2).map((r) => r.expires_at)).toEqual([FUTURE, FUTURE, PAST]);
  });

  it("is harmless when repeated", async () => {
    fakeDb([row(1)]);
    const notice = { providerName: "whop", saleId: "pay_1" };
    expect(await revokeDownloadLinks(notice)).toBe("revoked");
    expect(await revokeDownloadLinks(notice)).toBe("no_active_link");
  });

  it.each([
    [899, "partial_refund"],
    [900, "revoked"],
    [1026, "revoked"],
    [undefined, "revoked"],
  ])("a refund of %s cents on a 9.00 USD sale gives %s", async (refundedCents, want) => {
    const update = fakeDb([row(1)]);
    expect(await revokeDownloadLinks({ providerName: "whop", saleId: "pay_1", refundedCents })).toBe(want);
    expect(update).toHaveBeenCalledTimes(want === "revoked" ? 1 : 0);
  });

  it("throws on a database fault or a missing client, so the provider retries", async () => {
    fakeDb([row(1)], { message: "down" });
    await expect(revokeDownloadLinks({ providerName: "whop", saleId: "pay_1" }, AbortSignal.timeout(1000))).rejects.toThrow("update failed: down");
    getSupabaseAdmin.mockResolvedValue(null);
    await expect(revokeDownloadLinks({ providerName: "whop", saleId: "pay_1" })).rejects.toThrow("client unavailable");
  });
});
