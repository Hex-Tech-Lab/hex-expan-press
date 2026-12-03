import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

const db = vi.hoisted(() => ({
  upserts: [] as Array<{ table: string; row: Record<string, unknown>; opts: unknown }>,
  onUpsert: null as ((row: Record<string, unknown>, opts: unknown) => Promise<{ error: { code?: string; message: string } | null }>) | null,
}));

vi.mock("@supabase/supabase-js", () => ({
  createClient: () => ({
    from: (table: string) => ({
      upsert: async (row: Record<string, unknown>, opts: unknown) => {
        db.upserts.push({ table, row, opts });
        if (db.onUpsert) return db.onUpsert(row, opts);
        return { error: null };
      },
    }),
  }),
}));

import { buildSaleSnapshotRow, recordSaleSnapshot, type SaleSnapshotInput } from "../src/sale_snapshot.ts";

const FULL_WHOP_SNAPSHOT: SaleSnapshotInput = {
  occurred_at: "2026-12-03T14:34:30.076Z",
  time_precision: "milliseconds",
  settlement_currency: "USD",
  subtotal_usd: 9,
  tax_usd: 1.26,
  total_usd: 10.26,
  usd_total: 10.26,
  tax_rate_pct: 14,
  tax_behavior: "exclusive",
  presentment_currency: "EGP",
  presentment_subtotal: 495.81,
  presentment_tax: 69.41,
  presentment_total: 565.22,
  fx_rate_presentment_per_usd: 55.0897,
  fx_rate_low: 55.062347,
  fx_rate_high: 55.117017,
  fx_rate_exact: "55.089712",
  fx_rate_source: "whop payment quote pq_test_1: exchange_rate, exact, fixed until expires_at",
  quote_id: "pq_test_1",
  billing_country: "EG",
  provider_payment_id: "pay_whop_001",
};

describe("payments/src/sale_snapshot", () => {
  beforeEach(() => {
    db.upserts = [];
    db.onUpsert = null;
    vi.stubEnv("SUPABASE_URL", "https://unit.test.supabase.co");
    vi.stubEnv("SUPABASE_SECRET_KEY", "unit-test-key");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("upserts one row on (provider, sale_id) with the exact table columns and full snapshot jsonb", async () => {
    await recordSaleSnapshot("whop", "pay_whop_001", FULL_WHOP_SNAPSHOT);

    expect(db.upserts).toHaveLength(1);
    expect(db.upserts[0]!.table).toBe("payment_sale_snapshots");
    expect(db.upserts[0]!.opts).toEqual({ onConflict: "provider,sale_id", ignoreDuplicates: true });
    expect(db.upserts[0]!.row).toEqual({
      provider: "whop",
      sale_id: "pay_whop_001",
      occurred_at: "2026-12-03T14:34:30.076Z",
      time_precision: "milliseconds",
      settlement_currency: "USD",
      subtotal_usd: 9,
      tax_usd: 1.26,
      total_usd: 10.26,
      usd_total: 10.26,
      tax_rate_pct: 14,
      tax_behavior: "exclusive",
      presentment_currency: "EGP",
      presentment_subtotal: 495.81,
      presentment_tax: 69.41,
      presentment_total: 565.22,
      fx_rate_presentment_per_usd: 55.0897,
      fx_rate_source: "whop payment quote pq_test_1: exchange_rate, exact, fixed until expires_at",
      quote_id: "pq_test_1",
      billing_country: "EG",
      snapshot: FULL_WHOP_SNAPSHOT,
    });
    expect("fx_rate_low" in db.upserts[0]!.row).toBe(false);
    expect("fx_rate_high" in db.upserts[0]!.row).toBe(false);
    expect("fx_rate_exact" in db.upserts[0]!.row).toBe(false);
    expect("provider_payment_id" in db.upserts[0]!.row).toBe(false);
  });

  it("maps nullable snapshot fields cleanly to null when absent or null", async () => {
    const minimal: SaleSnapshotInput = {
      occurred_at: "2026-12-03T15:00:00.000Z",
      time_precision: "seconds",
      settlement_currency: "USD",
      subtotal_usd: 29,
      tax_usd: 0,
      total_usd: 29,
      usd_total: null,
      tax_rate_pct: 0,
      tax_behavior: null,
      presentment_currency: null,
      presentment_subtotal: null,
      presentment_tax: null,
      presentment_total: null,
      fx_rate_presentment_per_usd: null,
      fx_rate_low: null,
      fx_rate_high: null,
      fx_rate_exact: null,
      fx_rate_source: "not recorded: presentment amount missing from payload",
      quote_id: null,
      billing_country: null,
      provider_payment_id: "pay_whop_002",
    };

    await recordSaleSnapshot("whop", "pay_whop_002", minimal);

    expect(db.upserts).toHaveLength(1);
    expect(db.upserts[0]!.row).toMatchObject({
      provider: "whop",
      sale_id: "pay_whop_002",
      time_precision: "seconds",
      usd_total: null,
      tax_behavior: null,
      presentment_currency: null,
      presentment_subtotal: null,
      presentment_tax: null,
      presentment_total: null,
      fx_rate_presentment_per_usd: null,
      quote_id: null,
      billing_country: null,
      snapshot: minimal,
    });
  });

  it("logs with console.error and rethrows when Supabase returns an upsert error", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    db.onUpsert = async () => ({ error: { code: "23514", message: "check constraint violation" } });

    await expect(recordSaleSnapshot("whop", "pay_whop_err", FULL_WHOP_SNAPSHOT)).rejects.toThrow(
      /check constraint violation/,
    );
    expect(errSpy).toHaveBeenCalledTimes(1);
  });

  it("logs with console.error and rethrows when Supabase upsert rejects", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    db.onUpsert = async () => {
      throw new Error("network timeout");
    };

    await expect(recordSaleSnapshot("whop", "pay_whop_throw", FULL_WHOP_SNAPSHOT)).rejects.toThrow(/network timeout/);
    expect(errSpy).toHaveBeenCalledTimes(1);
  });

  it("fails loud and logs in a money-path runtime when Supabase env is missing", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.stubEnv("SUPABASE_URL", "");
    vi.stubEnv("SUPABASE_SECRET_KEY", "");
    vi.stubEnv("VERCEL_ENV", "production");

    await expect(recordSaleSnapshot("whop", "pay_whop_noenv", FULL_WHOP_SNAPSHOT)).rejects.toThrow(
      /SUPABASE_URL\/SUPABASE_SECRET_KEY missing/,
    );
    expect(errSpy).toHaveBeenCalledTimes(1);
    expect(db.upserts).toHaveLength(0);
  });

  it("no-ops outside a money-path runtime when Supabase env is missing", async () => {
    const UNSET = undefined as unknown as string;
    vi.stubEnv("SUPABASE_URL", "");
    vi.stubEnv("SUPABASE_SECRET_KEY", "");
    vi.stubEnv("VERCEL", UNSET);
    vi.stubEnv("VERCEL_ENV", UNSET);
    vi.stubEnv("AWS_LAMBDA_FUNCTION_NAME", UNSET);
    vi.stubEnv("NODE_ENV", "test");

    await expect(recordSaleSnapshot("whop", "pay_whop_local", FULL_WHOP_SNAPSHOT)).resolves.toBeUndefined();
    expect(db.upserts).toHaveLength(0);
  });
});

describe("payments/src/sale_snapshot row validation", () => {
  it("refuses a tax rate above 100 percent at the schema, not only at the adapter", () => {
    expect(() => buildSaleSnapshotRow("whop", "pay_rate_over", { ...FULL_WHOP_SNAPSHOT, tax_rate_pct: 100.01 })).toThrow(/tax_rate_pct/);
  });

  it("refuses a zero presentment FX rate: the table requires a positive rate", () => {
    expect(() => buildSaleSnapshotRow("whop", "pay_fx_zero", { ...FULL_WHOP_SNAPSHOT, fx_rate_presentment_per_usd: 0 })).toThrow(
      /fx_rate_presentment_per_usd/,
    );
  });
});
