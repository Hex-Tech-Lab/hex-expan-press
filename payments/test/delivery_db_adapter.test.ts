import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { getSupabaseAdmin } from "../src/supabase_admin";
import { productionDeps, saleDeliveryConfirmed, StaleFenceError } from "../src/delivery";
import { deliverySendBegun } from "../src/delivery_sends_store";
import { PAYMENT_PROVIDERS } from "../src/settings_registry";

// The production DB adapter, reached through productionDeps().db. A fake Supabase client records every
// table call and returns queued results, so each money-path branch can be driven directly.

type Result = { data?: unknown; error?: { code?: string; message: string } | null };
type Call = { table: string; ops: Array<[string, unknown[]]> };

const calls: Call[] = [];
let results: Result[] = [];

function fakeClient() {
  return {
    from(table: string) {
      const rec: Call = { table, ops: [] };
      calls.push(rec);
      const result: Result = results.shift() ?? { data: null, error: null };
      const chain = {
        then: (res: (v: Result) => unknown, rej: (e: unknown) => unknown) => Promise.resolve(result).then(res, rej),
        select: (...a: unknown[]) => (rec.ops.push(["select", a]), chain),
        insert: (...a: unknown[]) => (rec.ops.push(["insert", a]), chain),
        upsert: (...a: unknown[]) => (rec.ops.push(["upsert", a]), chain),
        update: (...a: unknown[]) => (rec.ops.push(["update", a]), chain),
        delete: (...a: unknown[]) => (rec.ops.push(["delete", a]), chain),
        eq: (...a: unknown[]) => (rec.ops.push(["eq", a]), chain),
        lte: (...a: unknown[]) => (rec.ops.push(["lte", a]), chain),
        contains: (...a: unknown[]) => (rec.ops.push(["contains", a]), chain),
        is: (...a: unknown[]) => (rec.ops.push(["is", a]), chain),
        order: (...a: unknown[]) => (rec.ops.push(["order", a]), chain),
        limit: (...a: unknown[]) => (rec.ops.push(["limit", a]), chain),
        maybeSingle: (...a: unknown[]) => (rec.ops.push(["maybeSingle", a]), chain),
      };
      return chain;
    },
  };
}

vi.mock("../src/supabase_admin", () => ({ getSupabaseAdmin: vi.fn() }));

const useClient = () =>
  vi.mocked(getSupabaseAdmin).mockResolvedValue(fakeClient() as unknown as Awaited<ReturnType<typeof getSupabaseAdmin>>);

const db = () => productionDeps().db;
const EXPIRES = new Date("2026-10-25T00:00:00Z");

beforeEach(() => {
  calls.length = 0;
  results = [];
});

describe("deliverySendBegun", () => {
  const send = { provider: "whop", saleId: "s-1", sendKind: "receipt" };
  it.each([[{ state: "claimed", fence: 5, created_at: "2026-12-27T00:00:00Z" }, true], [{ state: "sent", fence: 1 }, true], [null, false]])("row %j: %s", async (data, begun) => {
    useClient();
    results = [{ data, error: null }];
    expect(await deliverySendBegun(send)).toBe(begun);
    expect(calls[0].ops.filter(([op]) => op === "eq").map(([, args]) => args)).toEqual([["provider", "whop"], ["sale_id", "s-1"], ["send_kind", "receipt"]]);
  });

  it("throws when the row cannot be read, and quotes no database text", async () => {
    useClient();
    results = [{ data: null, error: { code: "57014", message: "row of buyer-sentinel" } }];
    await expect(deliverySendBegun(send)).rejects.toThrow(/lookup failed: code 57014$/);
  });
});

describe("supabaseDeliveryDb: recordLinkIssued", () => {
  it("inserts a link_issued row and returns true on success", async () => {
    useClient();
    results = [{ data: null, error: null }];
    const ok = await db().recordLinkIssued({ saleId: "s-1", productId: "p-1", tokenHash: "h".repeat(64), expiresAt: EXPIRES });
    expect(ok).toBe(true);
    const insert = calls[0].ops.find(([op]) => op === "insert")![1][0] as Record<string, unknown>;
    expect(calls[0].table).toBe("download_events");
    expect(insert).toMatchObject({ sale_id: "s-1", product_id: "p-1", token_hash: "h".repeat(64), event_type: "link_issued" });
    expect(insert.expires_at).toBe(EXPIRES.toISOString());
    expect(insert.link_generation).toBeUndefined();
  });

  it("includes link_generation when provided, and omits it when undefined", async () => {
    useClient();
    results = [{ data: null, error: null }, { data: null, error: null }];
    await db().recordLinkIssued({ saleId: "s-1", productId: "p-1", tokenHash: "h".repeat(64), expiresAt: EXPIRES, linkGeneration: 1700000000000 });
    const insertWithGen = calls[0].ops.find(([op]) => op === "insert")![1][0] as Record<string, unknown>;
    expect(insertWithGen.link_generation).toBe(1700000000000);

    await db().recordLinkIssued({ saleId: "s-1", productId: "p-1", tokenHash: "h".repeat(64), expiresAt: EXPIRES });
    const insertWithoutGen = calls[1].ops.find(([op]) => op === "insert")![1][0] as Record<string, unknown>;
    expect(insertWithoutGen.link_generation).toBeUndefined();
  });

  it("writes copy_required for a marked sale only: a database without the column still takes every other link", async () => {
    useClient();
    results = [{ data: null, error: null }, { data: null, error: null }];
    const link = { saleId: "s-1", productId: "p-1", tokenHash: "h".repeat(64), expiresAt: EXPIRES };
    await db().recordLinkIssued({ ...link, copyRequired: true });
    await db().recordLinkIssued(link);
    const [marked, plain] = calls.map((c) => c.ops.find(([op]) => op === "insert")![1][0] as Record<string, unknown>);
    expect(marked.copy_required).toBe(true);
    expect(plain).not.toHaveProperty("copy_required");
  });

  it("returns false on unique violation 23505 (one link per sale)", async () => {
    useClient();
    results = [{ data: null, error: { code: "23505", message: "duplicate key" } }];
    const ok = await db().recordLinkIssued({ saleId: "s-1", productId: "p-1", tokenHash: "h".repeat(64), expiresAt: EXPIRES });
    expect(ok).toBe(false);
  });

  it("throws on any other insert error, so the webhook retries", async () => {
    useClient();
    results = [{ data: null, error: { code: "08006", message: "connection lost" } }];
    await expect(
      db().recordLinkIssued({ saleId: "s-1", productId: "p-1", tokenHash: "h".repeat(64), expiresAt: EXPIRES }),
    ).rejects.toThrow(/link insert failed: code 08006$/);
  });

  it("throws when the admin client is unavailable", async () => {
    vi.mocked(getSupabaseAdmin).mockResolvedValue(null);
    await expect(
      db().recordLinkIssued({ saleId: "s-1", productId: "p-1", tokenHash: "h".repeat(64), expiresAt: EXPIRES }),
    ).rejects.toThrow(/Supabase admin client unavailable/);
  });
});

describe("supabaseDeliveryDb: productForAlias", () => {
  it("matches a Paddle alias on store_product_id, then paddle_product_id, never id", async () => {
    useClient();
    results = [
      { data: null, error: null },
      { data: { id: "p-9", title: "Book", release_path: "r/file.pdf" }, error: null },
    ];
    const product = await db().productForAlias("paddle", "paddle-alias");
    expect(product).toEqual({ id: "p-9", title: "Book", releasePath: "r/file.pdf" });
    expect(calls.map((c) => c.ops.find(([op]) => op === "eq")![1])).toEqual([
      ["store_product_id", "paddle-alias"],
      ["paddle_product_id", "paddle-alias"],
    ]);
  });

  it("a non-Paddle sale matches only store_product_id, never a Paddle-issued column", async () => {
    useClient();
    results = [{ data: null, error: null }];
    expect(await db().productForAlias("fungies", "shared-alias")).toBeNull();
    expect(calls.map((c) => c.ops.find(([op]) => op === "eq")![1])).toEqual([["store_product_id", "shared-alias"]]);
  });

  it("reads product_id_column capability from PAYMENT_PROVIDERS during delivery lookup (B-08)", async () => {
    useClient();
    const orig = PAYMENT_PROVIDERS.fungies.product_id_column;
    PAYMENT_PROVIDERS.fungies.product_id_column = "fungies_product_id";
    try {
      results = [
        { data: null, error: null },
        { data: { id: "p-f1", title: "Fungies Book", release_path: "r/f.pdf" }, error: null },
      ];
      const product = await db().productForAlias("fungies", "f-alias");
      expect(product).toEqual({ id: "p-f1", title: "Fungies Book", releasePath: "r/f.pdf" });
      expect(calls.map((c) => c.ops.find(([op]) => op === "eq")![1])).toEqual([
        ["store_product_id", "f-alias"],
        ["fungies_product_id", "f-alias"],
      ]);
    } finally {
      PAYMENT_PROVIDERS.fungies.product_id_column = orig;
    }
  });

  it("also matches a UUID alias on id", async () => {
    useClient();
    const uuid = "11111111-1111-4111-8111-111111111111";
    results = [
      { data: null, error: null },
      { data: null, error: null },
      { data: { id: uuid, title: null, release_path: null }, error: null },
    ];
    const product = await db().productForAlias("paddle", uuid);
    expect(product).toEqual({ id: uuid, title: "your ExpanPress title", releasePath: null });
    const lastColumn = calls[2].ops.find(([op]) => op === "eq")![1][0];
    expect(lastColumn).toBe("id");
  });

  it("returns null when no column matches", async () => {
    useClient();
    results = [
      { data: null, error: null },
      { data: null, error: null },
    ];
    expect(await db().productForAlias("paddle", "unknown-alias")).toBeNull();
  });

  it("throws on a lookup error instead of reporting the product as missing", async () => {
    useClient();
    results = [{ data: null, error: { message: "timeout" } }];
    await expect(db().productForAlias("paddle", "paddle-alias")).rejects.toThrow(/product lookup failed: timeout/);
  });
});

describe("supabaseDeliveryDb: confirmation and release", () => {
  it("deliveryConfirmed is true only when a DELIVERY_LINK_SENT row exists for the sale", async () => {
    useClient();
    results = [{ data: [{ id: 1 }], error: null }];
    expect(await db().deliveryConfirmed("paddle", "s-1")).toBe(true);
    results = [{ data: [], error: null }];
    expect(await db().deliveryConfirmed("paddle", "s-2")).toBe(false);
  });

  it("deliveryConfirmed filters on the indexed expression details->>sale_id, not contains", async () => {
    useClient();
    results = [{ data: [], error: null }];
    await db().deliveryConfirmed("paddle", "s-3");
    const ops = calls[calls.length - 1].ops.map(([name, args]) => [name, args]);
    expect(ops).toContainEqual(["eq", ["details->>sale_id", "s-3"]]);
    expect(ops.some(([name]) => name === "contains")).toBe(false);
  });

  it("deliveryConfirmed also filters on details->>provider, so another provider's sale ID never matches", async () => {
    useClient();
    results = [{ data: [], error: null }];
    await db().deliveryConfirmed("fungies", "s-4");
    // The provider-scoped lookup is the first query; the legacy check runs only when it finds nothing.
    const ops = calls[0].ops.map(([name, args]) => [name, args]);
    expect(ops).toContainEqual(["eq", ["details->>provider", "fungies"]]);
  });

  it("deliveryConfirmed throws on a lookup error rather than reporting unconfirmed", async () => {
    useClient();
    results = [{ data: null, error: { message: "boom" } }];
    await expect(db().deliveryConfirmed("paddle", "s-1")).rejects.toThrow(/delivery confirmation lookup failed: boom/);
  });

  it("confirmDelivery writes the audit row keyed by provider, sale_id and token_hash", async () => {
    useClient();
    results = [{ data: null, error: null }];
    await db().confirmDelivery({ provider: "paddle", saleId: "s-1", tokenHash: "h".repeat(64) });
    expect(calls[0].table).toBe("audit_log");
    const row = calls[0].ops.find(([op]) => op === "insert")![1][0] as { event: string; details: unknown };
    expect(row.event).toBe("DELIVERY_LINK_SENT");
    expect(row.details).toEqual({ provider: "paddle", sale_id: "s-1", token_hash: "h".repeat(64) });
  });

  it("confirmDelivery throws on a write error", async () => {
    useClient();
    results = [{ data: null, error: { message: "write refused" } }];
    await expect(db().confirmDelivery({ provider: "paddle", saleId: "s-1", tokenHash: "h".repeat(64) })).rejects.toThrow(
      /delivery confirmation write failed: write refused/,
    );
  });

  it("releaseLinkIssued deletes only the link_issued row for that sale and hash, and throws on error", async () => {
    useClient();
    results = [{ data: null, error: null }];
    await db().releaseLinkIssued({ saleId: "s-1", tokenHash: "h".repeat(64) });
    expect(calls[0].table).toBe("download_events");
    expect(calls[0].ops).toEqual([
      ["delete", []],
      ["eq", ["sale_id", "s-1"]],
      ["eq", ["token_hash", "h".repeat(64)]],
      ["eq", ["event_type", "link_issued"]],
    ]);
    results = [{ data: null, error: { message: "locked" } }];
    await expect(db().releaseLinkIssued({ saleId: "s-1", tokenHash: "h".repeat(64) })).rejects.toThrow(
      /link release failed: locked/,
    );
  });

  it("throws when the admin client is unavailable for productForAlias, releaseLinkIssued, deliveryConfirmed, and confirmDelivery", async () => {
    vi.mocked(getSupabaseAdmin).mockResolvedValue(null);
    await expect(db().productForAlias("paddle", "alias-1")).rejects.toThrow(/Supabase admin client unavailable/);
    await expect(db().releaseLinkIssued({ saleId: "s-1", tokenHash: "h".repeat(64) })).rejects.toThrow(/Supabase admin client unavailable/);
    await expect(db().deliveryConfirmed("paddle", "s-1")).rejects.toThrow(/Supabase admin client unavailable/);
    await expect(db().confirmDelivery({ provider: "paddle", saleId: "s-1", tokenHash: "h".repeat(64) })).rejects.toThrow(
      /Supabase admin client unavailable/,
    );
  });

  it("deliveryConfirmed treats null primary data as empty and throws if the legacy lookup errors", async () => {
    useClient();
    results = [
      { data: null, error: null },
      { data: null, error: { message: "legacy timeout" } },
    ];
    await expect(db().deliveryConfirmed("paddle", "s-null")).rejects.toThrow(/delivery confirmation lookup failed: legacy timeout/);
  });
});

describe("saleDeliveryConfirmed and productionDeps().createShortLink", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("saleDeliveryConfirmed delegates to supabaseDeliveryDb().deliveryConfirmed", async () => {
    useClient();
    results = [{ data: [{ id: 1 }], error: null }];
    await expect(saleDeliveryConfirmed("paddle", "s-confirmed")).resolves.toBe(true);
  });

  it("productionDeps().createShortLink delegates to createDubShortLink", async () => {
    vi.stubEnv("DUB_API_KEY", "dub_prod_key");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ shortLink: "https://go.expanpress.com/prod" }), { status: 200 })),
    );
    await expect(productionDeps().createShortLink("https://expanpress.com/books/d/tok")).resolves.toBe("https://go.expanpress.com/prod");
  });
});

describe("supabaseDeliveryDb: delivery_sends single-send & fence adapter", () => {
  it("claimDeliverySend uses upsert ignoreDuplicates and returns 'claimed' on new insert", async () => {
    useClient();
    results = [{ data: [{ state: "claimed", fence: 3 }], error: null }];
    const claim = await db().claimDeliverySend({ provider: "paddle", saleId: "s-10", sendKind: "buyer_receipt", fence: 3 });
    expect(claim).toEqual({ outcome: "claimed", fence: 3 });
    expect(calls[0].table).toBe("delivery_sends");
    expect(calls[0].ops[0]).toEqual([
      "upsert",
      [
        { provider: "paddle", sale_id: "s-10", send_kind: "buyer_receipt", fence: 3, state: "claimed" },
        { onConflict: "provider,sale_id,send_kind", ignoreDuplicates: true },
      ],
    ]);
  });

  it("claimDeliverySend conditionally updates fence <= newFence on conflict and rejects stale fence", async () => {
    useClient();
    results = [
      { data: [], error: null },
      { data: [], error: null },
      { data: { state: "claimed", fence: 5 }, error: null },
    ];
    await expect(
      db().claimDeliverySend({ provider: "paddle", saleId: "s-11", sendKind: "buyer_receipt", fence: 2 }),
    ).rejects.toThrow(StaleFenceError);
    const updateOps = calls[1].ops;
    expect(updateOps).toContainEqual(["lte", ["fence", 2]]);
  });

  it("markDeliverySent updates state='sent' conditionally with fence <= newFence and throws StaleFenceError on 0 rows", async () => {
    useClient();
    results = [{ data: [], error: null }];
    await expect(
      db().markDeliverySent({ provider: "paddle", saleId: "s-12", sendKind: "buyer_receipt", fence: 1 }),
    ).rejects.toThrow(StaleFenceError);
    expect(calls[0].ops).toContainEqual(["lte", ["fence", 1]]);
  });

  it("markDeliverySent clears link_ciphertext in the same update that sets state='sent', so no separate clear can be left behind", async () => {
    useClient();
    results = [{ data: [{ state: "sent", fence: 1 }], error: null }];
    await db().markDeliverySent({ provider: "paddle", saleId: "s-14", sendKind: "buyer_receipt", fence: 1 });
    expect(calls).toHaveLength(1);
    expect(calls[0].ops).toContainEqual(["update", [expect.objectContaining({ state: "sent", link_ciphertext: null })]]);
  });

  it("releaseDeliverySend deletes only state='claimed' scoped by fence <= newFence", async () => {
    useClient();
    results = [{ data: null, error: null }];
    await db().releaseDeliverySend({ provider: "paddle", saleId: "s-13", sendKind: "buyer_receipt", fence: 4 });
    expect(calls[0].table).toBe("delivery_sends");
    expect(calls[0].ops).toEqual([
      ["delete", []],
      ["eq", ["provider", "paddle"]],
      ["eq", ["sale_id", "s-13"]],
      ["eq", ["send_kind", "buyer_receipt"]],
      ["eq", ["state", "claimed"]],
      ["lte", ["fence", 4]],
    ]);
  });
});
