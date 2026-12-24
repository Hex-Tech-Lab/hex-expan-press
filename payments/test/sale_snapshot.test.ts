import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

const db = vi.hoisted(() => ({
  upserts: [] as Array<{ table: string; row: Record<string, unknown>; opts: unknown }>,
  onUpsert: null as ((row: Record<string, unknown>, opts: unknown) => Promise<{ error: { code?: string; message: string } | null }>) | null,
  selects: [] as Array<{ table: string; filters: Array<[string, unknown]> }>,
  signals: [] as AbortSignal[],
  onSelect: null as (() => Promise<{ data: unknown; error: { code?: string; message: string } | null }>) | null,
  createThrows: false,
}));

vi.mock("@supabase/supabase-js", () => ({
  createClient: () => {
    if (db.createThrows) throw new Error("client construction failed");
    return {
      from: (table: string) => ({
        upsert: async (row: Record<string, unknown>, opts: unknown) => {
          db.upserts.push({ table, row, opts });
          if (db.onUpsert) return db.onUpsert(row, opts);
          return { error: null };
        },
        select: (_columns: string) => {
          const filters: Array<[string, unknown]> = [];
          db.selects.push({ table, filters });
          const chain = {
            abortSignal: (signal: AbortSignal) => {
              db.signals.push(signal);
              return chain;
            },
            eq: (column: string, value: unknown) => {
              filters.push([column, value]);
              return chain;
            },
            maybeSingle: async () => (db.onSelect ? db.onSelect() : { data: null, error: null }),
          };
          return chain;
        },
      }),
    };
  },
}));

// Call-through spy: the real reporter still writes the console line and calls Sentry, and each call is recorded.
vi.mock("../src/fault_reporter.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/fault_reporter.ts")>();
  return { ...actual, reportPaymentFault: vi.fn(actual.reportPaymentFault) };
});

import { buildSaleSnapshotRow, currencyMinorUnits, decimalPlaces, recordSaleSnapshot, saleSnapshotRecorded, unusablePresentment, withoutPresentment, type SaleSnapshotInput } from "../src/sale_snapshot.ts";
import { NUMERIC_12_2_MAX, NUMERIC_14_4_MAX, NUMERIC_15_3_MAX } from "../src/provider.ts";
import { reportPaymentFault } from "../src/fault_reporter.ts";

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
  it("refuses an amount the numeric(12,2) column cannot hold, before any write", () => {
    // numeric(12,2) holds up to 9999999999.99; 10000000000 is one unit past it.
    expect(() => buildSaleSnapshotRow("whop", "pay_col_over", { ...FULL_WHOP_SNAPSHOT, subtotal_usd: 10_000_000_000 })).toThrow(/subtotal_usd/);
    expect(() => buildSaleSnapshotRow("whop", "pay_col_over", { ...FULL_WHOP_SNAPSHOT, fx_rate_presentment_per_usd: 10_000_000_000 })).toThrow(
      /fx_rate_presentment_per_usd/,
    );
  });

  // Parity between the schema bounds and the migration. Each bounded numeric column's maximum is derived from its precision in
  // the migration, and the schema must accept that maximum and refuse one unit above it. A drift fails here.
  it("the schema bounds match the numeric precisions of the migration", () => {
    const MIGRATION = fileURLToPath(new URL("../../supabase/migrations/20261203153130_payment_sale_snapshots.sql", import.meta.url));
    // Later migrations that change a column's type win over the create statement. Only statement lines count, not rollback comments.
    const WIDENING = fileURLToPath(new URL("../../supabase/migrations/20261213120000_payment_sale_snapshots_minor_units.sql", import.meta.url));
    const BOUNDED_COLUMNS = [
      "subtotal_usd",
      "tax_usd",
      "total_usd",
      "usd_total",
      "presentment_subtotal",
      "presentment_tax",
      "presentment_total",
      "fx_rate_presentment_per_usd",
    ];
    const expectedByPrecision: Record<string, number> = { "12,2": NUMERIC_12_2_MAX, "15,3": NUMERIC_15_3_MAX, "14,4": NUMERIC_14_4_MAX };
    const sql = readFileSync(MIGRATION, "utf8");
    const widening = readFileSync(WIDENING, "utf8");
    for (const column of BOUNDED_COLUMNS) {
      const match =
        new RegExp(`^\\s*alter column ${column} type numeric\\((\\d+),(\\d+)\\)`, "m").exec(widening) ??
        new RegExp(`^\\s+${column}\\s+numeric\\((\\d+),(\\d+)\\)`, "m").exec(sql);
      expect(match, `${column} is a numeric column in the migration`).not.toBeNull();
      const [, digits, scaleText] = match!;
      const scale = Number(scaleText);
      const precision = `${digits},${scaleText}`;
      const derivedMax = Number((10 ** (Number(digits) - scale) - 10 ** -scale).toFixed(scale));
      expect(derivedMax, `${column} ${precision} maximum`).toBe(expectedByPrecision[precision]);
      const base: SaleSnapshotInput = column.startsWith("presentment_") ? { ...FULL_WHOP_SNAPSHOT, presentment_currency: "KWD" } : FULL_WHOP_SNAPSHOT;
      expect(() => buildSaleSnapshotRow("whop", "pay_parity", { ...base, [column]: derivedMax }), column).not.toThrow();
      expect(
        () => buildSaleSnapshotRow("whop", "pay_parity", { ...base, [column]: Number((derivedMax + 10 ** -scale).toFixed(scale)) }),
        column,
      ).toThrow();
    }
  });

  it("accepts an amount at the column's exact upper bound", () => {
    expect(() => buildSaleSnapshotRow("whop", "pay_col_edge", { ...FULL_WHOP_SNAPSHOT, subtotal_usd: 9_999_999_999.99 })).not.toThrow();
  });

  it("refuses a tax rate above 100 percent at the schema, not only at the adapter", () => {
    expect(() => buildSaleSnapshotRow("whop", "pay_rate_over", { ...FULL_WHOP_SNAPSHOT, tax_rate_pct: 100.01 })).toThrow(/tax_rate_pct/);
  });

  it("refuses a zero presentment FX rate: the table requires a positive rate", () => {
    expect(() => buildSaleSnapshotRow("whop", "pay_fx_zero", { ...FULL_WHOP_SNAPSHOT, fx_rate_presentment_per_usd: 0 })).toThrow(
      /fx_rate_presentment_per_usd/,
    );
  });
});

describe("payments/src/sale_snapshot saleSnapshotRecorded (contended-sale confirm)", () => {
  beforeEach(() => {
    db.selects = [];
    db.signals = [];
    db.onSelect = null;
    vi.stubEnv("SUPABASE_URL", "https://unit.test.supabase.co");
    vi.stubEnv("SUPABASE_SECRET_KEY", "unit-test-key");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("reports true when the (provider, sale_id) snapshot row exists, reading the table on both keys", async () => {
    db.onSelect = async () => ({ data: { sale_id: "pay_whop_001" }, error: null });
    await expect(saleSnapshotRecorded("whop", "pay_whop_001")).resolves.toBe(true);
    expect(db.selects).toEqual([
      { table: "payment_sale_snapshots", filters: [["provider", "whop"], ["sale_id", "pay_whop_001"]] },
    ]);
  });

  it("reports false when no snapshot row exists, so a contended sale is not acknowledged", async () => {
    db.onSelect = async () => ({ data: null, error: null });
    await expect(saleSnapshotRecorded("whop", "pay_whop_missing")).resolves.toBe(false);
  });

  it("throws, logging the failure, when the confirm read errors, so the webhook answers 500 and the provider retries", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    db.onSelect = async () => ({ data: null, error: { code: "42501", message: "permission denied" } });
    await expect(saleSnapshotRecorded("whop", "pay_whop_err")).rejects.toThrow(
      /payment_sale_snapshots confirm failed: permission denied/,
    );
    expect(errSpy).toHaveBeenCalled();
  });

  it("throws in a money-path runtime with no Supabase client, never reporting recorded", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.stubEnv("SUPABASE_URL", "");
    vi.stubEnv("SUPABASE_SECRET_KEY", "");
    vi.stubEnv("VERCEL_ENV", "production");
    await expect(saleSnapshotRecorded("whop", "pay_whop_noenv")).rejects.toThrow(/missing in a money-path runtime — refusing to acknowledge a contended sale/);
    expect(db.selects).toHaveLength(0);
  });

  it("reports true outside a money-path runtime with no client, because nothing is written there by design", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const UNSET = undefined as unknown as string;
    vi.stubEnv("SUPABASE_URL", "");
    vi.stubEnv("SUPABASE_SECRET_KEY", "");
    vi.stubEnv("VERCEL", UNSET);
    vi.stubEnv("VERCEL_ENV", UNSET);
    vi.stubEnv("AWS_LAMBDA_FUNCTION_NAME", UNSET);
    vi.stubEnv("NODE_ENV", "test");
    await expect(saleSnapshotRecorded("whop", "pay_whop_local")).resolves.toBe(true);
  });
});

describe("payments/src/sale_snapshot saleSnapshotRecorded abort signal", () => {
  beforeEach(() => {
    db.selects = [];
    db.onSelect = null;
    db.signals = [];
    vi.stubEnv("SUPABASE_URL", "https://unit.test.supabase.co");
    vi.stubEnv("SUPABASE_SECRET_KEY", "unit-test-key");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("passes the request signal to the confirm query, so a stalled read is cut at the deadline", async () => {
    const controller = new AbortController();
    db.onSelect = async () => ({ data: { sale_id: "pay_whop_sig" }, error: null });
    await expect(saleSnapshotRecorded("whop", "pay_whop_sig", controller.signal)).resolves.toBe(true);
    expect(db.signals).toEqual([controller.signal]);
  });
});

describe("payments/src/sale_snapshot missing required fields fail loudly", () => {
  it("refuses a snapshot with no tax_usd, instead of writing 0 as the tax", () => {
    const { tax_usd: _omitted, ...withoutTax } = FULL_WHOP_SNAPSHOT;
    expect(() => buildSaleSnapshotRow("whop", "pay_whop_notax", withoutTax as SaleSnapshotInput)).toThrow(
      /row validation failed: tax_usd/,
    );
  });

  it("refuses a snapshot with no settlement_currency, instead of writing USD", () => {
    const { settlement_currency: _omitted, ...withoutCurrency } = FULL_WHOP_SNAPSHOT;
    expect(() => buildSaleSnapshotRow("whop", "pay_whop_nocur", withoutCurrency as SaleSnapshotInput)).toThrow(
      /row validation failed: settlement_currency/,
    );
  });
});

// Each of the seven report sites in payments/src/sale_snapshot.ts is exercised, and each must call reportPaymentFault
// with its area. Removing any one call fails the matching test below.
describe("payments/src/sale_snapshot fault reporting (seven report sites)", () => {
  const reportCallsFor = (area: string) =>
    vi.mocked(reportPaymentFault).mock.calls.filter(([, context]) => context.area === area);

  const stubNonMoneyRuntime = () => {
    const UNSET = undefined as unknown as string;
    vi.stubEnv("SUPABASE_URL", "");
    vi.stubEnv("SUPABASE_SECRET_KEY", "");
    vi.stubEnv("VERCEL", UNSET);
    vi.stubEnv("VERCEL_ENV", UNSET);
    vi.stubEnv("AWS_LAMBDA_FUNCTION_NAME", UNSET);
    vi.stubEnv("NODE_ENV", "test");
  };

  beforeEach(() => {
    db.upserts = [];
    db.onUpsert = null;
    db.selects = [];
    db.onSelect = null;
    db.signals = [];
    db.createThrows = false;
    vi.mocked(reportPaymentFault).mockClear();
    vi.stubEnv("SUPABASE_URL", "https://unit.test.supabase.co");
    vi.stubEnv("SUPABASE_SECRET_KEY", "unit-test-key");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("site 1, client creation failure: reports at error with the client area and rethrows", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    db.createThrows = true;

    await expect(recordSaleSnapshot("whop", "pay_client", FULL_WHOP_SNAPSHOT)).rejects.toThrow(/client construction failed/);
    const calls = reportCallsFor("sale_snapshot.client");
    expect(calls).toHaveLength(1);
    expect(calls[0]![1]).toEqual({ area: "sale_snapshot.client", extra: { action: "write" } });
    expect(calls[0]![0]).toBeInstanceOf(Error);
  });

  it("site 2, money-path runtime with no database: reports at error and refuses the write", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.stubEnv("SUPABASE_URL", "");
    vi.stubEnv("SUPABASE_SECRET_KEY", "");
    vi.stubEnv("VERCEL_ENV", "production");

    await expect(recordSaleSnapshot("whop", "pay_money_nodb", FULL_WHOP_SNAPSHOT)).rejects.toThrow(/refusing to drop sale snapshot/);
    const calls = reportCallsFor("sale_snapshot.client");
    expect(calls).toHaveLength(1);
    expect(calls[0]![1]).toMatchObject({ area: "sale_snapshot.client", extra: { action: "write" } });
    expect(calls[0]![1].level ?? "error").toBe("error");
  });

  it("site 3, invalid payload: a snapshot missing tax_usd reports the build_row area and rethrows before any write", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { tax_usd: _omitted, ...withoutTax } = FULL_WHOP_SNAPSHOT;

    await expect(recordSaleSnapshot("whop", "pay_bad_payload", withoutTax as SaleSnapshotInput)).rejects.toThrow(
      /row validation failed: tax_usd/,
    );
    const calls = reportCallsFor("sale_snapshot.build_row");
    expect(calls).toHaveLength(1);
    expect(calls[0]![1]).toEqual({ area: "sale_snapshot.build_row", extra: { provider: "whop", saleId: "pay_bad_payload" } });
    expect(db.upserts).toHaveLength(0);
  });

  it("site 4, not-configured non-money runtime: reports a warning on the write area and writes nothing", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    stubNonMoneyRuntime();

    await expect(recordSaleSnapshot("whop", "pay_local_write", FULL_WHOP_SNAPSHOT)).resolves.toBeUndefined();
    const calls = reportCallsFor("sale_snapshot.write");
    expect(calls).toHaveLength(1);
    expect(calls[0]![0]).toMatch(/Supabase not configured in this runtime; snapshot not written/);
    expect(calls[0]![1]).toMatchObject({ area: "sale_snapshot.write", level: "warning", extra: { provider: "whop", saleId: "pay_local_write" } });
    expect(db.upserts).toHaveLength(0);
  });

  it("site 5, upsert failure: reports at error on the write area and rethrows so the provider retries", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    db.onUpsert = async () => ({ error: { code: "23514", message: "check constraint violation" } });

    await expect(recordSaleSnapshot("whop", "pay_upsert_fail", FULL_WHOP_SNAPSHOT)).rejects.toThrow(/check constraint violation/);
    const calls = reportCallsFor("sale_snapshot.write");
    expect(calls).toHaveLength(1);
    expect(calls[0]![0]).toBeInstanceOf(Error);
    expect(calls[0]![1]).toEqual({ area: "sale_snapshot.write", extra: { provider: "whop", saleId: "pay_upsert_fail" } });
    expect(calls[0]![1].level ?? "error").toBe("error");
  });

  it("site 6, not-configured non-money runtime on confirm: reports a warning on the confirm area and returns recorded", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    stubNonMoneyRuntime();

    await expect(saleSnapshotRecorded("whop", "pay_local_confirm")).resolves.toBe(true);
    const calls = reportCallsFor("sale_snapshot.confirm");
    expect(calls).toHaveLength(1);
    expect(calls[0]![0]).toMatch(/snapshot confirm reports recorded/);
    expect(calls[0]![1]).toMatchObject({ area: "sale_snapshot.confirm", level: "warning", extra: { provider: "whop", saleId: "pay_local_confirm" } });
  });

  it("site 7, confirm read failure: reports at error on the confirm area and rethrows so the webhook answers 500", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    db.onSelect = async () => ({ data: null, error: { code: "42501", message: "permission denied" } });

    await expect(saleSnapshotRecorded("whop", "pay_confirm_fail")).rejects.toThrow(/confirm failed: permission denied/);
    const calls = reportCallsFor("sale_snapshot.confirm");
    expect(calls).toHaveLength(1);
    expect(calls[0]![0]).toBeInstanceOf(Error);
    expect(calls[0]![1]).toEqual({ area: "sale_snapshot.confirm", extra: { provider: "whop", saleId: "pay_confirm_fail" } });
    expect(calls[0]![1].level ?? "error").toBe("error");
  });
});

describe("payments/src/sale_snapshot minor units and signs (decision 13 Dec 2026)", () => {
  it("counts decimals the way the value is written", () => {
    expect(decimalPlaces(19.99)).toBe(2);
    expect(decimalPlaces(565)).toBe(0);
    expect(decimalPlaces(1e-7)).toBe(7);
    expect(decimalPlaces(0.1 + 0.2)).toBe(17);
    expect(decimalPlaces(-12.345)).toBe(3);
  });

  it("knows the ISO 4217 minor unit and refuses non-codes", () => {
    expect(currencyMinorUnits("USD")).toBe(2);
    expect(currencyMinorUnits("JPY")).toBe(0);
    expect(currencyMinorUnits("KWD")).toBe(3);
    expect(currencyMinorUnits("usd")).toBeUndefined();
    expect(currencyMinorUnits("EU")).toBeUndefined();
    // Well-formed codes that are not currencies a sale is priced in (cubic, PR 175): Intl would format these with 2 digits.
    expect(currencyMinorUnits("XYZ")).toBeUndefined();
    expect(currencyMinorUnits("XXX")).toBeUndefined();
  });

  it("refuses a USD amount with more than two decimals instead of letting the column round it", () => {
    for (const field of ["subtotal_usd", "tax_usd", "total_usd", "usd_total"]) {
      expect(() => buildSaleSnapshotRow("whop", "pay_usd_dp", { ...FULL_WHOP_SNAPSHOT, [field]: 10.255 }), field).toThrow(new RegExp(field));
    }
    expect(() => buildSaleSnapshotRow("whop", "pay_usd_float", { ...FULL_WHOP_SNAPSHOT, total_usd: 0.1 + 0.2 })).toThrow(/total_usd/);
  });

  it("refuses a presentment amount with more decimals than its currency allows", () => {
    expect(() => buildSaleSnapshotRow("whop", "pay_egp_dp", { ...FULL_WHOP_SNAPSHOT, presentment_total: 565.225 })).toThrow(/presentment_total.*EGP/);
    expect(() =>
      buildSaleSnapshotRow("whop", "pay_jpy_dp", { ...FULL_WHOP_SNAPSHOT, presentment_currency: "JPY", presentment_subtotal: 1500, presentment_tax: 210, presentment_total: 1710.5 }),
    ).toThrow(/presentment_total.*JPY/);
  });

  it("keeps a three-decimal currency's third decimal (KWD)", () => {
    const row = buildSaleSnapshotRow("whop", "pay_kwd", {
      ...FULL_WHOP_SNAPSHOT,
      presentment_currency: "KWD",
      presentment_subtotal: 2.765,
      presentment_tax: 0.387,
      presentment_total: 3.152,
    });
    expect(row.presentment_total).toBe(3.152);
    expect(row.presentment_subtotal).toBe(2.765);
  });

  it("refuses a currency whose minor unit is above the column scale (CLF has four)", () => {
    expect(() => buildSaleSnapshotRow("whop", "pay_clf", { ...FULL_WHOP_SNAPSHOT, presentment_currency: "CLF", presentment_total: 0.2501 })).toThrow(
      /presentment_total/,
    );
  });

  it("refuses a presentment currency that is not an ISO 4217 code", () => {
    expect(() => buildSaleSnapshotRow("whop", "pay_bad_ccy", { ...FULL_WHOP_SNAPSHOT, presentment_currency: "egp" })).toThrow(/presentment_currency/);
  });

  it("refuses a negative usd_total: refunds and credits have their own path", () => {
    expect(() => buildSaleSnapshotRow("whop", "pay_neg", { ...FULL_WHOP_SNAPSHOT, usd_total: -10.26 })).toThrow(/usd_total/);
  });

  it("the migration adds the non-negative checks the schema enforces", () => {
    const sql = readFileSync(
      fileURLToPath(new URL("../../supabase/migrations/20261213120000_payment_sale_snapshots_minor_units.sql", import.meta.url)),
      "utf8",
    );
    expect(sql).toMatch(/check \(usd_total is null or usd_total >= 0\)/);
    for (const column of ["presentment_subtotal", "presentment_tax", "presentment_total"]) {
      expect(sql).toContain(`(${column} is null or ${column} >= 0)`);
    }
    expect(sql.trim().endsWith("notify pgrst, 'reload schema';")).toBe(true);
  });
});

// Ultrareview finding 2 (PR 206): the webhook stores unusable presentment figures as not recorded instead of refusing the sale. That
// is safe only if unusablePresentment agrees with the row check on every presentment case, and the stripped snapshot always passes.
describe("unusablePresentment and withoutPresentment", () => {
  const cases: Array<[string, Record<string, string | number | null>, ReturnType<typeof unusablePresentment>]> = [
    ["EGP as sent", {}, null],
    ["lowercase code", { presentment_currency: "egp" }, "presentment_currency_not_iso"],
    ["made-up code", { presentment_currency: "ZZZ" }, "presentment_currency_not_iso"],
    ["JPY with decimals", { presentment_currency: "JPY", presentment_subtotal: 1500, presentment_tax: 0, presentment_total: 1500.5 }, "presentment_amount_precision"],
    ["JPY whole", { presentment_currency: "JPY", presentment_subtotal: 1500, presentment_tax: 0, presentment_total: 1500 }, null],
    ["KWD three decimals", { presentment_currency: "KWD", presentment_subtotal: 3.1, presentment_tax: 0.004, presentment_total: 3.104 }, null],
    // CLF has four minor digits where the runtime lists it, and is not a listed currency in some runtimes: refused either way.
    ["CLF past the column scale", { presentment_currency: "CLF", presentment_total: 0.2501 }, currencyMinorUnits("CLF") === undefined ? "presentment_currency_not_iso" : "presentment_amount_precision"],
    ["no currency, amount past the column scale", { presentment_currency: null, presentment_total: 1.2345 }, "presentment_amount_precision"],
    ["no presentment at all", { presentment_currency: null, presentment_subtotal: null, presentment_tax: null, presentment_total: null }, null],
    // cubic P1 and P2, PR 216: every presentment rule of the row check, not only the currency and the decimals.
    ["a currency that is not a string", { presentment_currency: 818 }, "presentment_currency_not_iso"],
    ["a finite amount past the column", { presentment_total: 1e307 }, "presentment_amount_out_of_range"],
    ["a negative amount", { presentment_tax: -1 }, "presentment_amount_out_of_range"],
    ["an amount that is not a number", { presentment_subtotal: "495.81" }, "presentment_amount_out_of_range"],
    ["a rate below the column floor", { fx_rate_presentment_per_usd: 0.00001 }, "presentment_fx_rate_out_of_range"],
    ["a rate past the column", { fx_rate_presentment_per_usd: 1e11 }, "presentment_fx_rate_out_of_range"],
  ];

  it.each(cases)("%s: agrees with the row check", (_name, over, expected) => {
    const snap = { ...FULL_WHOP_SNAPSHOT, ...over } as SaleSnapshotInput;
    expect(unusablePresentment(snap)).toBe(expected);
    const build = () => buildSaleSnapshotRow("whop", "pay_x", snap);
    if (expected === null) expect(build).not.toThrow();
    else expect(build).toThrow(/presentment/);
  });

  it.each(cases.filter(([, , e]) => e !== null))("%s: the stripped snapshot passes and keeps the USD figures", (_name, over) => {
    const snap = { ...FULL_WHOP_SNAPSHOT, ...over } as SaleSnapshotInput;
    const stripped = withoutPresentment(snap, "presentment currency not iso");
    const row = buildSaleSnapshotRow("whop", "pay_x", stripped);
    expect(row).toMatchObject({ presentment_currency: null, presentment_total: null, fx_rate_presentment_per_usd: null, fx_rate_source: "not recorded: presentment currency not iso" });
    expect(row.quote_id).toBeNull();
    expect(row.total_usd).toBe(FULL_WHOP_SNAPSHOT.total_usd);
    expect(row.subtotal_usd).toBe(FULL_WHOP_SNAPSHOT.subtotal_usd);
  });
});
