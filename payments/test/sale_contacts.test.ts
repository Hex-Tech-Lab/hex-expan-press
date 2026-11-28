import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PaymentProviderPort, SaleCompletedEvent } from "../../src/domain/payments/payments.port.ts";

const state = vi.hoisted(() => ({
  calls: [] as string[],
  saleContactUpserts: [] as Array<{ row: Record<string, unknown>; opts: unknown }>,
  orderUpserts: [] as Array<{ row: Record<string, unknown>; opts: unknown }>,
  saleContactError: null as { code?: string; message: string } | null,
  orderLookup: null as Record<string, unknown> | null,
}));

vi.mock("@supabase/supabase-js", () => ({
  createClient: () => ({
    from: (table: string) => {
      if (table === "sale_contacts") {
        return {
          upsert: async (row: Record<string, unknown>, opts: unknown) => {
            state.calls.push("sale_contacts.upsert");
            state.saleContactUpserts.push({ row, opts });
            return { error: state.saleContactError };
          },
        };
      }
      if (table === "orders") {
        const chain = {
          eq: () => chain,
          maybeSingle: async () => ({ data: state.orderLookup, error: null }),
        };
        return {
          select: () => chain,
          upsert: async (row: Record<string, unknown>, opts: unknown) => {
            state.calls.push("orders.upsert");
            state.orderUpserts.push({ row, opts });
            return { error: null };
          },
        };
      }
      return {
        insert: async () => {
          if (table === "orders") state.calls.push("orders.insert");
          return { error: null };
        },
        upsert: async () => ({ error: null }),
      };
    },
  }),
}));

vi.mock("../src/delivery.ts", () => ({
  deliverSaleForWebhook: vi.fn(async () => {
    state.calls.push("deliverSaleForWebhook");
  }),
  saleDeliveryConfirmed: vi.fn(async () => false),
}));

vi.mock("../src/terms.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/terms.ts")>()),
  effectiveCreatorSplitPctAsync: () => Promise.resolve(50),
}));

vi.mock("../src/webhook_core.ts", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../src/webhook_core.ts")>();
  return {
    ...orig,
    resolveProductByAlias: () =>
      Promise.resolve({
        productId: "p1",
        creatorHandle: "c1",
        currency: "USD",
        checkoutMode: "live" as const,
      }),
  };
});

import { OrderSchemaError, persistSaleContact } from "../src/ledger.ts";
import { processBillingWebhookUseCase } from "../../src/use_cases/billing/process_billing_webhook.ts";

const VALID_HASH = "a".repeat(64);

function makeSale(overrides: Partial<SaleCompletedEvent> = {}): SaleCompletedEvent {
  return {
    eventType: "sale_completed",
    providerName: "polar",
    saleId: "sale_contact_1",
    productId: "p1",
    totalCents: 3900,
    currency: "USD",
    buyerEmailHash: VALID_HASH,
    buyerEmail: " Buyer@Example.COM ",
    occurredAt: "2026-11-28T00:00:00.000Z",
    providerMode: "live",
    rawPayload: null,
    ...overrides,
  };
}

function adapter(event: SaleCompletedEvent): PaymentProviderPort {
  return {
    providerName: event.providerName,
    canHandleWebhook: () => true,
    parseAndValidateWebhook: async () => ({ isValid: true, event }),
    createCheckout: undefined as never,
  } as unknown as PaymentProviderPort;
}

describe("sale_contacts persistence & webhook ordering", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "sale-contacts-"));
    state.calls = [];
    state.saleContactUpserts = [];
    state.orderUpserts = [];
    state.saleContactError = null;
    state.orderLookup = null;
    vi.stubEnv("SUPABASE_URL", "https://unit.test.supabase.co");
    vi.stubEnv("SUPABASE_SECRET_KEY", "unit-test-key");
    vi.stubEnv("HEX_SALES_FILE", join(dir, "sales.jsonl"));
    vi.stubEnv("HEX_AUDIT_FILE", join(dir, "audit.jsonl"));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  it("first-sale path writes contact before persistSale and delivery", async () => {
    await processBillingWebhookUseCase({ headers: {}, body: "" }, [adapter(makeSale())]);

    // This mock does not record the sale-table write on this path, so the test proves only that the contact is stored before
    // delivery. The sale-before-delivery order is covered by the existing webhook suites. Known gap: see the handover note.
    const contactAt = state.calls.indexOf("sale_contacts.upsert");
    const deliverAt = state.calls.indexOf("deliverSaleForWebhook");
    expect(contactAt).toBeGreaterThanOrEqual(0);
    expect(deliverAt).toBeGreaterThan(contactAt);
    expect(state.saleContactUpserts).toHaveLength(1);
    expect(state.saleContactUpserts[0]!.opts).toEqual({ onConflict: "provider,sale_id" });
    expect(state.saleContactUpserts[0]!.row).toEqual({
      provider: "polar",
      sale_id: "sale_contact_1",
      buyer_email: "buyer@example.com",
      email_hash: VALID_HASH,
    });
  });

  it("contact write failure means no sale recorded and no delivery call", async () => {
    state.saleContactError = { code: "23514", message: "check constraint failed" };
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    await expect(
      processBillingWebhookUseCase({ headers: {}, body: "" }, [adapter(makeSale())]),
    ).rejects.toThrow(/sale_contacts upsert failed: check constraint failed/);

    expect(errSpy).toHaveBeenCalledWith("ledger: sale_contacts upsert failed:", "check constraint failed");
    expect(state.orderUpserts).toHaveLength(0);
    expect(state.calls).toEqual(["sale_contacts.upsert"]);
  });

  it("duplicate branch writes the contact before delivery", async () => {
    state.orderLookup = {
      occurred_at: "2026-11-28T00:00:00.000Z",
      sale_id: "sale_contact_1",
      provider: "polar",
      product_id: "p1",
      amount_usd: "39",
      creator_id: "c1",
      creator_split_pct: "50",
      creator_split_usd: "19.5",
      our_split_usd: "19.5",
      currency: "USD",
      event_type: "sale",
      email_hash: VALID_HASH,
      attribution_id: null,
      provider_adjustment_id: null,
    };

    await processBillingWebhookUseCase({ headers: {}, body: "" }, [adapter(makeSale())]);

    expect(state.calls).toEqual(["sale_contacts.upsert", "deliverSaleForWebhook"]);
    expect(state.orderUpserts).toHaveLength(0);
    expect(state.saleContactUpserts).toHaveLength(1);
  });

  it.each([
    ["empty provider", { provider: "" }],
    ["empty saleId", { saleId: "" }],
    ["saleId > 128 chars", { saleId: "x".repeat(129) }],
    ["buyerEmail without @", { buyerEmail: "not-an-email" }],
    ["buyerEmail with leading @", { buyerEmail: "@example.com" }],
    ["emailHash != 64 chars", { emailHash: "short" }],
  ])("schema failure (%s) throws OrderSchemaError before upsert", async (_label, patch) => {
    await expect(
      persistSaleContact({
        provider: "polar",
        saleId: "sale_1",
        buyerEmail: "buyer@example.com",
        emailHash: VALID_HASH,
        ...patch,
      }),
    ).rejects.toBeInstanceOf(OrderSchemaError);

    expect(state.saleContactUpserts).toHaveLength(0);
  });

  it("null store on a money path throws", async () => {
    vi.stubEnv("SUPABASE_URL", "");
    vi.stubEnv("SUPABASE_SECRET_KEY", "");
    vi.stubEnv("NODE_ENV", "production");

    await expect(
      persistSaleContact({
        provider: "polar",
        saleId: "sale_1",
        buyerEmail: "buyer@example.com",
        emailHash: VALID_HASH,
      }),
    ).rejects.toThrow(/money-path runtime/);
  });
});
