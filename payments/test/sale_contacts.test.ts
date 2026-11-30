import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { rmSync } from "node:fs";
import { join } from "node:path";
import type { PaymentProviderPort, SaleCompletedEvent } from "../../src/domain/payments/payments.port.ts";

// The ledger resolves its sales file from the registry at import time, so the path is redirected before any import.
const sandbox = await vi.hoisted(async () => {
  const { mkdtempSync: mkdir } = await import("node:fs");
  const { tmpdir: tmp } = await import("node:os");
  const { join: joinPath } = await import("node:path");
  const dir = mkdir(joinPath(tmp(), "sale-contacts-ledger-"));
  return { dir, salesFile: joinPath(dir, "sales.jsonl") };
});
vi.mock("../src/settings_registry.ts", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../src/settings_registry.ts")>();
  return { ...orig, GLOBAL: { ...orig.GLOBAL, paths: { ...orig.GLOBAL.paths, sales_ledger: sandbox.salesFile } } };
});

const state = vi.hoisted(() => ({
  calls: [] as string[],
  saleContactUpserts: [] as Array<{ row: Record<string, unknown>; opts: unknown }>,
  orderWrites: [] as Array<{ row: Record<string, unknown> }>,
  orderWriteError: null as { code?: string; message: string } | null,
  saleContactError: null as { code?: string; message: string } | null,
  existingContact: null as Record<string, unknown> | null,
  orderLookup: null as Record<string, unknown> | null,
}));

vi.mock("@supabase/supabase-js", () => ({
  createClient: () => ({
    from: (table: string) => {
      if (table === "sale_contacts") {
        const chain = {
          eq: () => chain,
          maybeSingle: async () => ({ data: state.existingContact, error: null }),
        };
        return {
          select: () => chain,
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
          upsert: async (row: Record<string, unknown>) => {
            state.calls.push("orders.upsert");
            state.orderWrites.push({ row });
            return { error: state.orderWriteError };
          },
          insert: async (row: Record<string, unknown>) => {
            state.calls.push("orders.insert");
            state.orderWrites.push({ row });
            return { error: state.orderWriteError };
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

import { deliverSaleForWebhook } from "../src/delivery.ts";
import { DeliveryBlockedError } from "../src/delivery_errors.ts";
import { OrderSchemaError, SaleContactConflictError, persistSaleContact } from "../src/ledger.ts";
import type { SaleRecord } from "../src/ledger.ts";
import { processBillingWebhookUseCase } from "../../src/use_cases/billing/process_billing_webhook.ts";

const VALID_HASH = "a".repeat(64);
const OTHER_HASH = "b".repeat(64);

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

/** A recorded sale as the orders table returns it (the anchor the contact write is checked against). */
function recordedSale(overrides: Partial<SaleRecord> = {}): SaleRecord {
  return {
    ts: "2026-11-28T00:00:00.000Z",
    sale_id: "sale_contact_1",
    provider: "polar",
    product_id: "p1",
    amount_usd: 39,
    creator_id: "c1",
    creator_split_pct: 50,
    creator_split_usd: 19.5,
    our_split_usd: 19.5,
    currency: "USD",
    email_hash: VALID_HASH,
    ...overrides,
  } as SaleRecord;
}

function orderRow(email_hash: string | null = VALID_HASH) {
  return {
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
    email_hash,
    attribution_id: null,
    provider_adjustment_id: null,
  };
}

describe("sale_contacts persistence & webhook ordering", () => {
  let dir: string;

  beforeEach(() => {
    dir = sandbox.dir;
    rmSync(sandbox.salesFile, { force: true });
    state.calls = [];
    state.saleContactUpserts = [];
    state.orderWrites = [];
    state.orderWriteError = null;
    state.saleContactError = null;
    state.existingContact = null;
    state.orderLookup = null;
    vi.mocked(deliverSaleForWebhook).mockClear();
    vi.stubEnv("SUPABASE_URL", "https://unit.test.supabase.co");
    vi.stubEnv("SUPABASE_SECRET_KEY", "unit-test-key");
    vi.stubEnv("HEX_SALES_FILE", join(dir, "sales.jsonl"));
    vi.stubEnv("HEX_AUDIT_FILE", join(dir, "audit.jsonl"));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it("first-sale path writes the sale, then the contact, then delivery", async () => {
    await processBillingWebhookUseCase({ headers: {}, body: "" }, [adapter(makeSale())]);

    expect(state.calls.indexOf("orders.upsert")).toBeGreaterThanOrEqual(0);
    expect(state.calls.indexOf("sale_contacts.upsert")).toBeGreaterThan(state.calls.indexOf("orders.upsert"));
    expect(state.calls.indexOf("deliverSaleForWebhook")).toBeGreaterThan(state.calls.indexOf("sale_contacts.upsert"));
    expect(state.saleContactUpserts).toHaveLength(1);
    expect(state.saleContactUpserts[0]!.opts).toEqual({ onConflict: "provider,sale_id" });
    expect(state.saleContactUpserts[0]!.row).toEqual({
      provider: "polar",
      sale_id: "sale_contact_1",
      buyer_email: "buyer@example.com",
      email_hash: VALID_HASH,
    });
  });

  // F4: the sale is durable before the contact. A contact-write failure after a recorded sale throws a plain error (500),
  // so the provider retries; the retry takes the duplicate path, which rewrites the contact idempotently.
  it("contact write failure after sale success: the sale stays recorded, the error is retryable, and no delivery runs", async () => {
    state.saleContactError = { code: "23514", message: "check constraint failed" };
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    await expect(
      processBillingWebhookUseCase({ headers: {}, body: "" }, [adapter(makeSale())]),
    ).rejects.toThrow(/sale_contacts upsert failed: check constraint failed/);

    expect(errSpy).toHaveBeenCalledWith("ledger: sale_contacts upsert failed:", "check constraint failed");
    expect(state.calls).toEqual(["orders.upsert", "sale_contacts.upsert"]);
    expect(deliverSaleForWebhook).not.toHaveBeenCalled();
  });

  // F4: a sale-write failure leaves no orphan contact, because the contact is never written before its sale.
  it("sale write failure leaves no orphan contact and no delivery", async () => {
    state.orderWriteError = { message: "orders write rejected" };

    await expect(
      processBillingWebhookUseCase({ headers: {}, body: "" }, [adapter(makeSale())]),
    ).rejects.toThrow(/orders upsert failed/);

    expect(state.calls).toEqual(["orders.upsert"]);
    expect(state.saleContactUpserts).toHaveLength(0);
    expect(deliverSaleForWebhook).not.toHaveBeenCalled();
  });

  it("duplicate branch writes the contact before delivery", async () => {
    state.orderLookup = orderRow();

    await processBillingWebhookUseCase({ headers: {}, body: "" }, [adapter(makeSale())]);

    expect(state.calls).toEqual(["sale_contacts.upsert", "deliverSaleForWebhook"]);
    expect(state.saleContactUpserts).toHaveLength(1);
  });

  // The contact is validated before the sale is booked: a malformed contact books nothing and sends nothing.
  it("a malformed buyer contact is refused before the sale is booked: no orders write and no delivery", async () => {
    await expect(
      processBillingWebhookUseCase({ headers: {}, body: "" }, [adapter(makeSale({ buyerEmailHash: "z".repeat(64) }))]),
    ).rejects.toBeInstanceOf(OrderSchemaError);

    expect(state.orderWrites).toHaveLength(0);
    expect(state.saleContactUpserts).toHaveLength(0);
    expect(deliverSaleForWebhook).not.toHaveBeenCalled();
  });

  // F3: a sale without a buyer email is recorded; only the contact row is skipped, and delivery is blocked (no_email, 422).
  it("missing buyer email: the sale is recorded, no contact row is written, and delivery is blocked with no_email (422)", async () => {
    vi.mocked(deliverSaleForWebhook).mockRejectedValueOnce(new DeliveryBlockedError("no_email", "sale_contact_1"));

    await expect(
      processBillingWebhookUseCase({ headers: {}, body: "" }, [adapter(makeSale({ buyerEmail: undefined }))]),
    ).rejects.toMatchObject({ httpStatus: 422, message: expect.stringMatching(/no buyer email/) });

    expect(state.calls).toEqual(["orders.upsert"]);
    expect(deliverSaleForWebhook).toHaveBeenCalledTimes(1);
    expect(state.saleContactUpserts).toHaveLength(0);
  });

  // F1: the contact hash must equal the recorded sale's hash, enforced at the contact write.
  it("mismatch: a contact whose hash differs from the sale's orders.email_hash is rejected with no write", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});

    await expect(
      persistSaleContact({ sale: recordedSale({ email_hash: OTHER_HASH }), buyerEmail: "buyer@example.com", emailHash: VALID_HASH }),
    ).rejects.toBeInstanceOf(SaleContactConflictError);

    expect(state.saleContactUpserts).toHaveLength(0);
  });

  it("matching hash with no stored contact: the contact is written", async () => {
    await persistSaleContact({ sale: recordedSale(), buyerEmail: "buyer@example.com", emailHash: VALID_HASH });

    expect(state.saleContactUpserts).toHaveLength(1);
  });

  // F1: a replay that changes the stored contact email is rejected, not silently overwritten.
  it("replay with a changed email is rejected and the stored contact is not overwritten", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    state.existingContact = { buyer_email: "old@example.com", email_hash: VALID_HASH };

    await expect(
      persistSaleContact({ sale: recordedSale(), buyerEmail: "new@example.com", emailHash: VALID_HASH }),
    ).rejects.toBeInstanceOf(SaleContactConflictError);

    expect(state.saleContactUpserts).toHaveLength(0);
  });

  // F1: a replay that changes the stored contact hash (with the same email text) is rejected too.
  it("replay with a changed hash is rejected", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    state.existingContact = { buyer_email: "buyer@example.com", email_hash: OTHER_HASH };

    await expect(
      persistSaleContact({ sale: recordedSale({ email_hash: OTHER_HASH }), buyerEmail: "buyer@example.com", emailHash: VALID_HASH }),
    ).rejects.toBeInstanceOf(SaleContactConflictError);

    expect(state.saleContactUpserts).toHaveLength(0);
  });

  it("identical replay is accepted: no error and no second write", async () => {
    state.existingContact = { buyer_email: "buyer@example.com", email_hash: VALID_HASH };

    await expect(
      persistSaleContact({ sale: recordedSale(), buyerEmail: "buyer@example.com", emailHash: VALID_HASH }),
    ).resolves.toBeUndefined();

    expect(state.saleContactUpserts).toHaveLength(0);
  });

  it.each([
    ["empty provider", { sale: recordedSale({ provider: "" }) }],
    ["saleId > 128 chars", { sale: recordedSale({ sale_id: "x".repeat(129) }) }],
    ["buyerEmail without @", { buyerEmail: "not-an-email" }],
    ["buyerEmail with leading @", { buyerEmail: "@example.com" }],
    ["emailHash != 64 chars", { emailHash: "short" }],
    ["emailHash 64 chars but not hex", { emailHash: "z".repeat(64), sale: recordedSale({ email_hash: "z".repeat(64) }) }],
  ])("schema failure (%s) throws OrderSchemaError before upsert", async (_label, patch) => {
    await expect(
      persistSaleContact({
        sale: recordedSale(),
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
      persistSaleContact({ sale: recordedSale(), buyerEmail: "buyer@example.com", emailHash: VALID_HASH }),
    ).rejects.toThrow(/money-path runtime/);
  });
});
