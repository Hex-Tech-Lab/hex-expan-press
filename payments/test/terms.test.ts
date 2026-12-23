// Boundary tests for payments/src/terms.ts around effective_from (ADR 0100 (private register)).
import { beforeEach, describe, expect, it, vi } from "vitest";
import { TERMS_VALUES } from "../../web/src/lib/__tests__/support/creator_terms.ts";

const EFFECTIVE_FROM = "2026-06-01T12:00:00.000Z";
const EFFECTIVE_MS = Date.parse(EFFECTIVE_FROM);
const BEFORE = new Date(EFFECTIVE_MS - 1).toISOString();
const AT = new Date(EFFECTIVE_MS).toISOString();
const AFTER = new Date(EFFECTIVE_MS + 1).toISOString();

const MID = Number(TERMS_VALUES.mid);
const MAX = Number(TERMS_VALUES.max);

const mockState = vi.hoisted(() => ({
  fileDoc: { terms: [] as Array<Record<string, unknown>> },
  dbRows: [] as Array<{ creator_id: string; product_id: string; effective_from: string; creator_split_pct: string }>,
}));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    existsSync: (p: string) => (String(p).endsWith("terms.json") ? true : actual.existsSync(p)),
    readFileSync: (p: string, enc?: unknown) =>
      String(p).endsWith("terms.json") ? JSON.stringify(mockState.fileDoc) : actual.readFileSync(p, enc as never),
  };
});

vi.mock("../src/supabase_admin.ts", () => ({
  getSupabaseAdmin: async () => ({
    from: (table: string) => {
      const filters: Array<[string, string, string]> = [];
      let orderDesc = false;
      let limitCount = Number.POSITIVE_INFINITY;
      const run = () => {
        if (table === "creators") {
          const handle = filters.find(([op, col]) => op === "eq" && col === "handle")?.[2];
          return { data: handle === "creator_a" ? { id: "cr-1" } : null, error: null };
        }
        if (table === "products") {
          const storeId = filters.find(([op, col]) => op === "eq" && col === "store_product_id")?.[2];
          return { data: storeId === "prod_a" ? { id: "pr-1" } : null, error: null };
        }
        if (table === "creator_terms") {
          let rows = mockState.dbRows.filter((r) => {
            for (const [op, col, val] of filters) {
              if (op === "eq" && r[col as keyof typeof r] !== val) return false;
              if (op === "lte" && col === "effective_from" && Date.parse(r.effective_from) > Date.parse(val)) return false;
            }
            return true;
          });
          if (orderDesc) rows = [...rows].sort((a, b) => Date.parse(b.effective_from) - Date.parse(a.effective_from));
          rows = rows.slice(0, limitCount);
          return { data: rows[0] ?? null, error: null };
        }
        return { data: null, error: null };
      };
      const query = {
        select: () => query,
        eq: (col: string, val: string) => {
          filters.push(["eq", col, val]);
          return query;
        },
        lte: (col: string, val: string) => {
          filters.push(["lte", col, val]);
          return query;
        },
        order: (_col: string, opts?: { ascending?: boolean }) => {
          orderDesc = opts?.ascending === false;
          return query;
        },
        limit: (n: number) => {
          limitCount = n;
          return query;
        },
        maybeSingle: async () => run(),
      };
      return query;
    },
  }),
}));

import { effectiveCreatorSplitPct, effectiveCreatorSplitPctAsync } from "../src/terms.ts";

describe("effectiveCreatorSplitPct boundary around effective_from", () => {
  beforeEach(() => {
    mockState.fileDoc = {
      terms: [{ creator_id: "cr-1", product_id: "pr-1", effective_from: EFFECTIVE_FROM, creator_split_pct: MID }],
    };
  });

  it("returns null just before, the row value exactly at, and the row value just after effective_from", () => {
    expect(effectiveCreatorSplitPct("cr-1", "pr-1", BEFORE)).toBeNull();
    expect(effectiveCreatorSplitPct("cr-1", "pr-1", AT)).toBe(MID);
    expect(effectiveCreatorSplitPct("cr-1", "pr-1", AFTER)).toBe(MID);
  });

  it("switches from an earlier row to a newer row right at effective_from", () => {
    mockState.fileDoc = {
      terms: [
        { creator_id: "cr-1", product_id: "pr-1", effective_from: "2026-01-01T00:00:00.000Z", creator_split_pct: MID },
        { creator_id: "cr-1", product_id: "pr-1", effective_from: EFFECTIVE_FROM, creator_split_pct: MAX },
      ],
    };
    expect(effectiveCreatorSplitPct("cr-1", "pr-1", BEFORE)).toBe(MID);
    expect(effectiveCreatorSplitPct("cr-1", "pr-1", AT)).toBe(MAX);
    expect(effectiveCreatorSplitPct("cr-1", "pr-1", AFTER)).toBe(MAX);
  });
});

describe("effectiveCreatorSplitPctAsync boundary around effective_from", () => {
  beforeEach(() => {
    mockState.dbRows = [
      { creator_id: "cr-1", product_id: "pr-1", effective_from: EFFECTIVE_FROM, creator_split_pct: TERMS_VALUES.mid },
    ];
  });

  it("returns null just before, the row value exactly at, and the row value just after effective_from", async () => {
    await expect(effectiveCreatorSplitPctAsync("creator_a", "prod_a", BEFORE)).resolves.toBeNull();
    await expect(effectiveCreatorSplitPctAsync("creator_a", "prod_a", AT)).resolves.toBe(MID);
    await expect(effectiveCreatorSplitPctAsync("creator_a", "prod_a", AFTER)).resolves.toBe(MID);
  });

  it("switches from an earlier row to a newer row right at effective_from", async () => {
    mockState.dbRows = [
      { creator_id: "cr-1", product_id: "pr-1", effective_from: "2026-01-01T00:00:00.000Z", creator_split_pct: TERMS_VALUES.mid },
      { creator_id: "cr-1", product_id: "pr-1", effective_from: EFFECTIVE_FROM, creator_split_pct: TERMS_VALUES.max },
    ];
    await expect(effectiveCreatorSplitPctAsync("creator_a", "prod_a", BEFORE)).resolves.toBe(MID);
    await expect(effectiveCreatorSplitPctAsync("creator_a", "prod_a", AT)).resolves.toBe(MAX);
    await expect(effectiveCreatorSplitPctAsync("creator_a", "prod_a", AFTER)).resolves.toBe(MAX);
  });
});
