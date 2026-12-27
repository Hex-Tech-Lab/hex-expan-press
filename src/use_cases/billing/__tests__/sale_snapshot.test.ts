import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { noMarkedSales } from "./support/sale_contacts_table";
import { bookingSwitchesOn } from "./support/booking_switches";
import { rmSync } from "node:fs";
import type {
  PaymentProviderPort,
  SaleCompletedEvent,
  RefundIssuedEvent,
  RefundReversedEvent,
} from "../../../domain/payments/payments.port.ts";
import { processBillingWebhookUseCase } from "../process_billing_webhook.ts";

const delivery = vi.hoisted(() => ({
  deliverSaleForWebhook: vi.fn(async () => undefined),
  saleDeliveryConfirmed: vi.fn(async () => false),
}));
vi.mock("../../../../payments/src/delivery.ts", () => delivery);

// Ending the download link has its own tests (payments/test/link_revocation.test.ts). Here only when it is asked for.
const revokeDownloadLinks = vi.hoisted(() => vi.fn(async (_notice: unknown, _signal?: unknown) => "revoked"));
const applyRecordedRefunds = vi.hoisted(() => vi.fn(async (_provider: string, _saleId: string, _signal?: unknown) => undefined));
vi.mock("../../../../payments/src/link_revocation.ts", () => ({ applyRecordedRefunds, revokeDownloadLinks }));

const setnx = vi.fn<(...args: unknown[]) => Promise<number>>();
let mockFenceSeq = 0;

vi.mock("../../../../src/infrastructure/redis/redis.client.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../../src/infrastructure/redis/redis.client.ts")>()),
  expanRedis: {
    setnx: (...a: unknown[]) => setnx(...a),
    incr: vi.fn(async () => ++mockFenceSeq),
    expire: vi.fn(async () => 1),
    compareAndDel: vi.fn(async () => 1),
    del: vi.fn(async () => 1),
  },
}));

const supa = vi.hoisted(() => ({
  orders: [] as Array<Record<string, unknown>>,
  snapshots: [] as Array<{ row: Record<string, unknown>; opts: unknown }>,
  snapshotUpsertError: null as { code?: string; message: string } | null,
}));

vi.mock("@supabase/supabase-js", () => ({
  createClient: () => ({
    from: (table: string) => {
      if (table === "sale_artifacts") return noMarkedSales();
      if (table === "payment_sale_snapshots") {
        return {
          upsert: async (row: Record<string, unknown>, opts: unknown) => {
            if (supa.snapshotUpsertError) {
              return { error: supa.snapshotUpsertError };
            }
            supa.snapshots.push({ row, opts });
            return { error: null };
          },
        };
      }
      if (table === "orders") {
        const filters: Record<string, unknown> = {};
        const eq = (col: string, val: unknown): object => {
          filters[col] = val;
          return { eq, in: eq, maybeSingle };
        };
        const maybeSingle = async () => {
          const hit = supa.orders.find(
            (r) =>
              r.provider === filters.provider &&
              r.sale_id === filters.sale_id &&
              (filters.event_type === undefined || r.event_type === filters.event_type),
          );
          return { data: hit ?? null, error: null };
        };
        const makeUpdateChain = () => ({
          eq: () => makeUpdateChain(),
          lte: () => makeUpdateChain(),
          select: async () => ({ data: [] as unknown[], error: null as unknown }),
        });
        return {
          select: () => ({ eq }),
          upsert: async (row: Record<string, unknown>) => {
            supa.orders.push(row);
            return { error: null };
          },
          update: () => makeUpdateChain(),
          insert: async (row: Record<string, unknown>) => {
            supa.orders.push(row);
            return { error: null };
          },
        };
      }
      return {
        insert: async () => ({ error: null }),
        upsert: async () => ({ error: null }),
      };
    },
  }),
}));

vi.mock("../../../../payments/src/webhook_core.ts", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../../../../payments/src/webhook_core.ts")>();
  return {
    ...orig,
    resolveProductByAlias: async (alias: string) =>
      alias === "p1" ? { productId: "p1", creatorHandle: "c1", currency: "USD", checkoutMode: "live" } : null,
  };
});

vi.mock("../../../../payments/src/terms.ts", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  effectiveCreatorSplitPct: () => 50,
  effectiveCreatorSplitPctAsync: async () => 50,
}));

const salesFileDir = vi.hoisted(() => `/tmp/hook-snapshot-${Date.now()}-${crypto.randomUUID()}`);
const salesFilePath = vi.hoisted(() => `${salesFileDir}/sales.jsonl`);

vi.mock("../../../../payments/src/settings_registry.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../../payments/src/settings_registry.ts")>();
  return {
    ...actual,
    GLOBAL: {
      ...actual.GLOBAL,
      paths: { ...actual.GLOBAL.paths, sales_ledger: salesFilePath },
    },
    isRegisteredPaymentProvider: () => true,
    isEnabledPaymentProvider: () => true,
    paymentProviderSetting: () => undefined,
    allowsDeferredBuyerEmail: () => false,
    isMoneyPath: () => true,
  };
});

function adapterFor(event: SaleCompletedEvent | RefundIssuedEvent | RefundReversedEvent): PaymentProviderPort {
  return {
    providerName: event.providerName,
    canHandleWebhook: () => true,
    parseAndValidateWebhook: async () => ({ isValid: true, event }),
    createCheckout: undefined as never,
  } as unknown as PaymentProviderPort;
}

const WHOP_SNAPSHOT = {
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
  fx_rate_exact: null,
  fx_rate_source: "derived from two rounded amounts; true rate lies in [fx_rate_low, fx_rate_high]; no quote on payment, exact rate not stored by Whop",
  quote_id: null,
  billing_country: "EG",
  provider_payment_id: "pay_whop_snap_1",
} as const;

const BASE_SALE: SaleCompletedEvent = {
  eventType: "sale_completed",
  providerName: "whop",
  saleId: "pay_whop_snap_1",
  productId: "p1",
  totalCents: 900,
  currency: "USD",
  buyerEmailHash: "0xabc123",
  buyerEmail: "buyer@example.com",
  occurredAt: "2026-12-03T14:34:30.076Z",
  providerMode: "live",
  rawPayload: null,
};

bookingSwitchesOn();

describe("processBillingWebhookUseCase: payment_sale_snapshots persistence", () => {
  beforeEach(() => {
    supa.orders = [];
    supa.snapshots = [];
    supa.snapshotUpsertError = null;
    mockFenceSeq = 0;
    setnx.mockReset();
    setnx.mockResolvedValue(1);
    delivery.deliverSaleForWebhook.mockClear();
    delivery.saleDeliveryConfirmed.mockClear();
    vi.stubEnv("UPSTASH_REDIS_REST_URL", "https://unit.test.upstash.io");
    vi.stubEnv("UPSTASH_REDIS_REST_TOKEN", "unit-redis-token");
    vi.stubEnv("SUPABASE_URL", "https://unit.test.supabase.co");
    vi.stubEnv("SUPABASE_SECRET_KEY", "unit-test-key");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    rmSync(salesFileDir, { recursive: true, force: true });
  });

  it("upserts one row to payment_sale_snapshots with exact columns when saleSnapshot is set", async () => {
    const event: SaleCompletedEvent = {
      ...BASE_SALE,
      saleSnapshot: WHOP_SNAPSHOT,
    };

    await expect(
      processBillingWebhookUseCase({ headers: {}, body: "" }, [adapterFor(event)]),
    ).resolves.toBeUndefined();

    expect(supa.orders).toHaveLength(1);
    expect(supa.snapshots).toHaveLength(1);
    expect(supa.snapshots[0]!.opts).toEqual({ onConflict: "provider,sale_id", ignoreDuplicates: true });
    expect(supa.snapshots[0]!.row).toEqual({
      provider: "whop",
      sale_id: "pay_whop_snap_1",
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
      fx_rate_source: WHOP_SNAPSHOT.fx_rate_source,
      quote_id: null,
      billing_country: "EG",
      snapshot: WHOP_SNAPSHOT,
    });
  });

  it("applies refunds that arrived early after the snapshot is stored and before delivery, on the first sale and on a replay", async () => {
    const event: SaleCompletedEvent = { ...BASE_SALE, saleSnapshot: WHOP_SNAPSHOT };
    for (const run of ["first", "replay"]) {
      const storedBefore = supa.snapshots.length;
      let storedWhenApplied = -1;
      applyRecordedRefunds.mockReset().mockImplementation(async () => void (storedWhenApplied = supa.snapshots.length));
      delivery.deliverSaleForWebhook.mockClear();
      await processBillingWebhookUseCase({ headers: {}, body: "" }, [adapterFor(event)]);
      expect(applyRecordedRefunds.mock.calls.map(([provider, saleId]) => [provider, saleId]), run).toEqual([["whop", BASE_SALE.saleId]]);
      expect(storedWhenApplied, run).toBe(storedBefore + 1);
      expect(applyRecordedRefunds.mock.invocationCallOrder[0], run).toBeLessThan(delivery.deliverSaleForWebhook.mock.invocationCallOrder[0]!);
    }
  });

  it("sends no book when the early refunds cannot be read, so the provider retries the sale", async () => {
    applyRecordedRefunds.mockReset().mockRejectedValueOnce(new Error("refund part: lookup failed: down"));
    delivery.deliverSaleForWebhook.mockClear();
    const send = () => processBillingWebhookUseCase({ headers: {}, body: "" }, [adapterFor({ ...BASE_SALE, saleSnapshot: WHOP_SNAPSHOT })]);
    await expect(send()).rejects.toThrow("lookup failed");
    expect(delivery.deliverSaleForWebhook).not.toHaveBeenCalled();
    await send();
    expect(applyRecordedRefunds).toHaveBeenCalledTimes(2);
    expect(delivery.deliverSaleForWebhook).toHaveBeenCalledTimes(1);
    expect(applyRecordedRefunds.mock.invocationCallOrder[1]).toBeLessThan(delivery.deliverSaleForWebhook.mock.invocationCallOrder[0]!);
  });

  // Ultrareview finding 2 (PR 206): a paid sale whose buyer-currency figures the table would refuse was answered 422, so no order
  // was booked and no link was sent. The sale now books and delivers on its USD figures, with the presentment record set to not
  // recorded and the reason kept in fx_rate_source.
  it.each([
    ["a presentment currency that is not ISO 4217", { presentment_currency: "ZZZ" }, "presentment currency not iso"],
    ["a JPY total with decimals", { presentment_currency: "JPY", presentment_subtotal: 1500, presentment_tax: 0, presentment_total: 1500.5 }, "presentment amount precision"],
    ["a USD-style amount past the column scale with no currency", { presentment_currency: null, presentment_total: 1.2345 }, "presentment amount precision"],
  ])("books, stores and delivers a sale with %s, presentment not recorded", async (_name, over, reason) => {
    const event: SaleCompletedEvent = { ...BASE_SALE, saleSnapshot: { ...WHOP_SNAPSHOT, ...over } };
    await expect(processBillingWebhookUseCase({ headers: {}, body: "" }, [adapterFor(event)])).resolves.toBeUndefined();
    expect(supa.orders).toHaveLength(1);
    expect(delivery.deliverSaleForWebhook).toHaveBeenCalledTimes(1);
    expect(supa.snapshots).toHaveLength(1);
    const row = supa.snapshots[0]!.row;
    expect(row).toMatchObject({
      total_usd: 10.26,
      usd_total: 10.26,
      presentment_currency: null,
      presentment_subtotal: null,
      presentment_tax: null,
      presentment_total: null,
      fx_rate_presentment_per_usd: null,
      fx_rate_source: `not recorded: ${reason}`,
    });
    expect((row.snapshot as Record<string, unknown>).fx_rate_low).toBeNull();
  });

  it("reports dropped presentment figures once, on the first booking, not again on a provider retry", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const event: SaleCompletedEvent = { ...BASE_SALE, saleSnapshot: { ...WHOP_SNAPSHOT, presentment_currency: "ZZZ" } };
    await processBillingWebhookUseCase({ headers: {}, body: "" }, [adapterFor(event)]);
    await processBillingWebhookUseCase({ headers: {}, body: "" }, [adapterFor(event)]);
    expect(delivery.deliverSaleForWebhook).toHaveBeenCalledTimes(2);
    expect(warn.mock.calls.filter((c) => String(c[0]).includes("presentment figures not recorded"))).toHaveLength(1);
  });

  it("still refuses before any write when a USD figure is wrong, since the sale books on USD", async () => {
    const event: SaleCompletedEvent = { ...BASE_SALE, saleSnapshot: { ...WHOP_SNAPSHOT, total_usd: 10.261 } };
    await expect(processBillingWebhookUseCase({ headers: {}, body: "" }, [adapterFor(event)])).rejects.toMatchObject({ httpStatus: 422 });
    expect(supa.orders).toHaveLength(0);
    expect(delivery.deliverSaleForWebhook).not.toHaveBeenCalled();
  });

  it("writes no snapshot row when saleSnapshot is absent", async () => {
    const event: SaleCompletedEvent = {
      ...BASE_SALE,
      providerName: "polar",
      saleId: "sale_no_snap_1",
    };

    await expect(
      processBillingWebhookUseCase({ headers: {}, body: "" }, [adapterFor(event)]),
    ).resolves.toBeUndefined();

    expect(supa.orders).toHaveLength(1);
    expect(supa.snapshots).toHaveLength(0);
  });

  it("logs with console.error and rethrows when snapshot upsert fails, then heals on retry", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    supa.snapshotUpsertError = { code: "57014", message: "statement timeout" };
    const event: SaleCompletedEvent = {
      ...BASE_SALE,
      saleSnapshot: WHOP_SNAPSHOT,
    };

    await expect(
      processBillingWebhookUseCase({ headers: {}, body: "" }, [adapterFor(event)]),
    ).rejects.toThrow(/statement timeout/);

    expect(supa.orders).toHaveLength(1);
    expect(supa.snapshots).toHaveLength(0);
    expect(errSpy).toHaveBeenCalled();

    // Provider retries after 500: order already exists, snapshot upsert succeeds and heals.
    supa.snapshotUpsertError = null;
    await expect(
      processBillingWebhookUseCase({ headers: {}, body: "" }, [adapterFor(event)]),
    ).resolves.toBeUndefined();

    expect(supa.orders).toHaveLength(1);
    expect(supa.snapshots).toHaveLength(1);
    expect(supa.snapshots[0]!.opts).toEqual({ onConflict: "provider,sale_id", ignoreDuplicates: true });
  });

  it("never writes a snapshot for a refund event", async () => {
    await expect(
      processBillingWebhookUseCase({ headers: {}, body: "" }, [
        adapterFor({ ...BASE_SALE, saleId: "sale_for_refund_1", saleSnapshot: WHOP_SNAPSHOT }),
      ]),
    ).resolves.toBeUndefined();
    expect(supa.snapshots).toHaveLength(1);

    const refund: RefundIssuedEvent = {
      eventType: "refund_issued",
      providerName: "whop",
      saleId: "sale_for_refund_1",
      totalCents: 900,
      currency: "USD",
      occurredAt: "2026-12-04T00:00:00.000Z",
      rawPayload: null,
    };

    await expect(
      processBillingWebhookUseCase({ headers: {}, body: "" }, [adapterFor(refund)]),
    ).resolves.toBeUndefined();

    // Still only the original sale snapshot; the refund wrote no snapshot.
    expect(supa.snapshots).toHaveLength(1);
    expect(supa.orders.some((o) => o.event_type === "refund")).toBe(true);
  });
});
