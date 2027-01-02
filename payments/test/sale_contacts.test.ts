import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { noMarkedSales } from "../../src/use_cases/billing/__tests__/support/sale_contacts_table.ts";
import { rmSync } from "node:fs";
import { inspect } from "node:util";
import { join } from "node:path";
import type { PaymentProviderPort, SaleCompletedEvent } from "../../src/domain/payments/payments.port.ts";
import { hashEmail } from "../src/provider.ts";
import { bookingSwitchesOn } from "../../src/use_cases/billing/__tests__/support/booking_switches.ts";

// The ledger resolves its sales file from the registry at import time, so redirect before any import.
const sandbox = await vi.hoisted(async () => {
  const { mkdtempSync: mkdir } = await import("node:fs");
  const { tmpdir: tmp } = await import("node:os");
  const { join: joinPath } = await import("node:path");
  const dir = mkdir(joinPath(tmp(), "sale-contacts-ledger-"));
  return { dir, salesFile: joinPath(dir, "sales.jsonl") };
});

const faultState = vi.hoisted(() => ({
  calls: [] as Array<{ err: unknown; context: Record<string, unknown> }>,
}));
vi.mock("../src/fault_reporter.ts", () => ({
  reportPaymentFault: vi.fn((err: unknown, context: Record<string, unknown>) => {
    faultState.calls.push({ err, context });
  }),
}));

const switchState = vi.hoisted(() => ({ enabled: true }));
vi.mock("../src/settings_registry.ts", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../src/settings_registry.ts")>();
  return {
    ...orig,
    GLOBAL: { ...orig.GLOBAL, paths: { ...orig.GLOBAL.paths, sales_ledger: sandbox.salesFile } },
    saleContactsCaptureOn: () => switchState.enabled,
  };
});

const state = vi.hoisted(() => ({
  calls: [] as string[],
  saleContactUpserts: [] as Array<{ row: Record<string, unknown>; opts: unknown }>,
  saleContactReads: 0,
  orderWrites: [] as Array<{ row: Record<string, unknown> }>,
  orderWriteError: null as { code?: string; message: string } | null,
  saleContactReadError: null as { code?: string; message: string } | null,
  saleContactReadThrow: null as unknown,
  saleContactUpsertError: null as { code?: string; message: string } | null,
  saleContactUpsertThrow: null as unknown,
  saleContactConfirmError: null as { code?: string; message: string } | null,
  createClientError: null as Error | null,
  existingContact: null as Record<string, unknown> | null,
  /** A contact another worker writes after this one's read and before its write. */
  racingContact: null as Record<string, unknown> | null,
  /** The write returns no row and none is stored. */
  contactVanishes: false,
  orderLookup: null as Record<string, unknown> | null,
  deliveredSales: new Set<string>(),
  emailsSent: 0,
  lockAcquired: true,
}));

vi.mock("@supabase/supabase-js", () => ({
  createClient: () => {
    if (state.createClientError) throw state.createClientError;
    return {
      from: (table: string) => {
        if (table === "sale_artifacts") return noMarkedSales();
        if (table === "sale_contacts") {
          const selectState = { cols: "" };
          const readFn = async () => {
            state.saleContactReads += 1;
            state.calls.push(`sale_contacts.select:${selectState.cols}`);
            if (selectState.cols === "sale_id" && state.saleContactConfirmError) {
              return { data: null, error: state.saleContactConfirmError };
            }
            if (state.saleContactReadThrow) throw state.saleContactReadThrow;
            if (state.saleContactReadError) return { data: null, error: state.saleContactReadError };
            return { data: state.existingContact, error: null };
          };
          const chain = {
            eq: () => chain,
            abortSignal: () => chain,
            maybeSingle: readFn,
          };
          return {
            select: (cols: string) => {
              selectState.cols = cols;
              return chain;
            },
            upsert: (row: Record<string, unknown>, opts: unknown) => {
              const exec = async () => {
                state.calls.push("sale_contacts.upsert");
                state.saleContactUpserts.push({ row, opts });
                if (state.saleContactUpsertThrow) throw state.saleContactUpsertThrow;
                if (state.saleContactUpsertError) return { error: state.saleContactUpsertError };
                if (state.contactVanishes) return { data: [], error: null };
                state.existingContact ??= state.racingContact;
                if (state.existingContact) return { data: [], error: null };
                state.existingContact = { ...row };
                return { data: [{ sale_id: row.sale_id }], error: null };
              };
              return { select: () => ({ abortSignal: exec, then: (ok: (value: unknown) => unknown, bad: (err: unknown) => unknown) => exec().then(ok, bad) }) };
            },
          };
        }
        if (table === "orders") {
          const chain = {
            eq: () => chain,
            abortSignal: () => chain,
            maybeSingle: async () => ({ data: state.orderLookup, error: null }),
          };
          const updateChain = {
            eq: () => updateChain,
            lte: () => updateChain,
            select: async () => ({ data: [] as unknown[], error: null as unknown }),
          };
          return {
            select: () => chain,
            update: () => updateChain,
            upsert: async (row: Record<string, unknown>) => {
              state.calls.push("orders.upsert");
              state.orderWrites.push({ row });
              if (!state.orderWriteError) state.orderLookup = { ...row };
              return { error: state.orderWriteError };
            },
            insert: async (row: Record<string, unknown>) => {
              state.calls.push("orders.insert");
              state.orderWrites.push({ row });
              if (!state.orderWriteError) state.orderLookup = { ...row };
              return { error: state.orderWriteError };
            },
          };
        }
        return {
          insert: async () => ({ error: null }),
          upsert: async () => ({ error: null }),
        };
      },
    };
  },
}));

// These cases are about something else: every book here may be sold (payments/test/sale_block.test.ts has the rule).
vi.mock("../src/sale_block.ts", () => ({ reportSaleOfBlockedBook: async () => undefined }));
vi.mock("../src/delivery.ts", () => ({
  deliverSaleForWebhook: vi.fn(async (input: { provider: string; saleId: string }) => {
    state.calls.push("deliverSaleForWebhook");
    const key = `${input.provider}:${input.saleId}`;
    if (!state.deliveredSales.has(key)) {
      state.deliveredSales.add(key);
      state.emailsSent += 1;
    }
  }),
  saleDeliveryConfirmed: vi.fn(async (provider: string, saleId: string) =>
    state.deliveredSales.has(`${provider}:${saleId}`),
  ),
}));

vi.mock("../src/terms.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/terms.ts")>()),
  effectiveCreatorSplitPctAsync: () => Promise.resolve(50),
}));

vi.mock("../src/webhook_core.ts", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../src/webhook_core.ts")>();
  return {
    ...orig,
    withIdempotencyLock: async (_key: string, fn: (fence?: number) => Promise<unknown>) => {
      if (!state.lockAcquired) throw new orig.WebhookInFlightError(_key);
      return fn(1);
    },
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
import {
  contactPeriodOver,
  OrderSchemaError,
  SaleContactConflictError,
  parseSaleContact,
  persistSaleContact,
  saleContactRecorded,
  storedBuyerEmail,
} from "../src/ledger.ts";
import type { SaleRecord } from "../src/ledger.ts";
import { GLOBAL } from "../src/settings_registry.ts";
import { WebhookValidationError } from "../../src/domain/webhook/webhook_errors.ts";
import { WebhookInFlightError } from "../src/webhook_core.ts";
import { processBillingWebhookUseCase } from "../../src/use_cases/billing/process_billing_webhook.ts";

const SAMPLE_EMAIL = " Buyer@Example.COM ";
const NORMALIZED_EMAIL = "buyer@example.com";
const VALID_HASH = hashEmail(SAMPLE_EMAIL);
const OTHER_EMAIL = "other@example.com";
const OTHER_HASH = hashEmail(OTHER_EMAIL);
const LEAK_EMAIL = "secret-buyer-991@example.test";
const LEAK_HASH = hashEmail(LEAK_EMAIL);

function makeSale(overrides: Partial<SaleCompletedEvent> = {}): SaleCompletedEvent {
  return {
    eventType: "sale_completed",
    providerName: "polar",
    saleId: "sale_contact_1",
    productId: "p1",
    totalCents: 3900,
    currency: "USD",
    buyerEmailHash: VALID_HASH,
    buyerEmail: SAMPLE_EMAIL,
    occurredAt: "2026-12-23T00:00:00.000Z",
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

function recordedSale(overrides: Partial<SaleRecord> = {}): SaleRecord {
  return {
    ts: "2026-12-23T00:00:00.000Z",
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
    occurred_at: "2026-12-23T00:00:00.000Z",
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
    buyer_email_consent: null,
    provider_adjustment_id: null,
  };
}

function serializeAll(items: unknown[]): string {
  return JSON.stringify(items, (_key, value) => {
    if (value instanceof Error) {
      return { name: value.name, message: value.message, cause: (value as { cause?: unknown }).cause };
    }
    return value;
  });
}

bookingSwitchesOn();

// The sales below have fixed dates. The clock stands still at a day inside their retention period, whatever today is.
beforeEach(() => void vi.setSystemTime("2026-12-27T00:00:00.000Z"));
afterEach(() => void vi.useRealTimers());

describe("sale_contacts persistence & webhook ordering (ADR-0067 Part 1)", () => {
  beforeEach(() => {
    rmSync(sandbox.salesFile, { force: true });
    switchState.enabled = true;
    faultState.calls = [];
    state.calls = [];
    state.saleContactUpserts = [];
    state.saleContactReads = 0;
    state.orderWrites = [];
    state.orderWriteError = null;
    state.saleContactReadError = null;
    state.saleContactReadThrow = null;
    state.saleContactUpsertError = null;
    state.saleContactUpsertThrow = null;
    state.saleContactConfirmError = null;
    state.createClientError = null;
    state.existingContact = null;
    state.racingContact = null;
    state.contactVanishes = false;
    state.orderLookup = null;
    state.deliveredSales = new Set();
    state.emailsSent = 0;
    state.lockAcquired = true;
    vi.mocked(deliverSaleForWebhook).mockClear();
    vi.stubEnv("SUPABASE_SECRET_KEY", "unit-test-key");
    vi.stubEnv("HEX_SALES_FILE", join(sandbox.dir, "sales.jsonl"));
    vi.stubEnv("HEX_AUDIT_FILE", join(sandbox.dir, "audit.jsonl"));
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("switch OFF: makes zero calls to sale_contacts and behaves exactly as today", async () => {
    switchState.enabled = false;
    await processBillingWebhookUseCase({ headers: {}, body: "" }, [adapter(makeSale())]);

    expect(state.saleContactReads).toBe(0);
    expect(state.saleContactUpserts).toHaveLength(0);
    expect(state.calls).toEqual(["orders.insert", "deliverSaleForWebhook"]);
  });

  it("switch OFF under contended lock: never queries sale_contacts", async () => {
    switchState.enabled = false;
    state.lockAcquired = false;
    state.orderLookup = orderRow();
    state.deliveredSales.add("polar:sale_contact_1");

    await expect(processBillingWebhookUseCase({ headers: {}, body: "" }, [adapter(makeSale())])).resolves.toBeUndefined();
    expect(state.saleContactReads).toBe(0);
  });

  it("switch ON first-sale: books sale, delivers receipt, THEN writes contact with hashEmail()", async () => {
    await processBillingWebhookUseCase({ headers: {}, body: "" }, [adapter(makeSale())]);

    const orderIdx = state.calls.indexOf("orders.insert");
    const deliverIdx = state.calls.indexOf("deliverSaleForWebhook");
    const upsertIdx = state.calls.indexOf("sale_contacts.upsert");
    expect(orderIdx).toBeGreaterThanOrEqual(0);
    expect(deliverIdx).toBeGreaterThan(orderIdx);
    expect(upsertIdx).toBeGreaterThan(deliverIdx);
    expect(state.saleContactUpserts).toHaveLength(1);
    expect(state.saleContactUpserts[0]!.opts).toEqual({ onConflict: "provider,sale_id", ignoreDuplicates: true });
    expect(state.saleContactUpserts[0]!.row).toEqual({
      provider: "polar",
      sale_id: "sale_contact_1",
      buyer_email: NORMALIZED_EMAIL,
      email_hash: VALID_HASH,
    });
  });

  it("contact write failure: sale is booked, delivery STILL runs, Sentry reported, retry writes contact with NO second email", async () => {
    state.saleContactUpsertError = { code: "23514", message: `check constraint failed for ${LEAK_EMAIL}` };
    const sale = makeSale({ buyerEmail: LEAK_EMAIL, buyerEmailHash: LEAK_HASH });

    // Attempt 1: sale booked, email delivered, contact write fails loudly (retryable 500)
    await expect(processBillingWebhookUseCase({ headers: {}, body: "" }, [adapter(sale)])).rejects.toMatchObject({
      alreadyReported: true,
    });
    expect(state.orderWrites).toHaveLength(1);
    expect(state.emailsSent).toBe(1);
    expect(faultState.calls).toHaveLength(1);
    expect(faultState.calls[0]!.context.area).toBe("sale_contacts.write");
    expect(serializeAll(faultState.calls)).not.toContain("secret-buyer-991");

    // Attempt 2 (provider retry): contact store recovers; duplicate path writes contact without a second email
    state.saleContactUpsertError = null;
    await expect(processBillingWebhookUseCase({ headers: {}, body: "" }, [adapter(sale)])).resolves.toBeUndefined();
    expect(state.emailsSent).toBe(1);
    expect(state.existingContact).toMatchObject({
      provider: "polar",
      sale_id: "sale_contact_1",
      buyer_email: LEAK_EMAIL,
      email_hash: LEAK_HASH,
    });
  });

  it("contact write timeout: delivery STILL runs, Sentry reported, and error is retryable 503", async () => {
    const abortErr = new DOMException(`timeout for ${LEAK_EMAIL}`, "TimeoutError");
    state.saleContactUpsertThrow = abortErr;
    const sale = makeSale({ buyerEmail: LEAK_EMAIL, buyerEmailHash: LEAK_HASH });

    await expect(processBillingWebhookUseCase({ headers: {}, body: "" }, [adapter(sale)])).rejects.toMatchObject({
      httpStatus: 503,
      alreadyReported: true,
    });
    expect(state.emailsSent).toBe(1);
    expect(faultState.calls).toHaveLength(1);
    expect(faultState.calls[0]!.context).toMatchObject({ area: "sale_contacts.write", tags: { path: "timeout", provider: "polar" } });
    expect(serializeAll(faultState.calls)).not.toContain("secret-buyer-991");
  });

  it("sale write failure leaves no orphan contact and no delivery", async () => {
    state.orderWriteError = { message: "orders write rejected" };

    await expect(processBillingWebhookUseCase({ headers: {}, body: "" }, [adapter(makeSale())])).rejects.toThrow(/orders upsert failed/);
    expect(state.saleContactUpserts).toHaveLength(0);
    expect(deliverSaleForWebhook).not.toHaveBeenCalled();
  });

  it("contended lock with switch ON: refuses 200 if contact missing, acknowledges if contact present", async () => {
    state.lockAcquired = false;
    state.orderLookup = orderRow();
    state.deliveredSales.add("polar:sale_contact_1");

    await expect(processBillingWebhookUseCase({ headers: {}, body: "" }, [adapter(makeSale())])).rejects.toBeInstanceOf(WebhookInFlightError);

    state.existingContact = { sale_id: "sale_contact_1" };
    await expect(processBillingWebhookUseCase({ headers: {}, body: "" }, [adapter(makeSale())])).resolves.toBeUndefined();
  });

  it("contended lock past the retention period: acknowledged without a contact, because none is stored any more", async () => {
    state.lockAcquired = false;
    state.orderLookup = { ...orderRow(), occurred_at: new Date(Date.now() - (GLOBAL.retention.buyer_contact_days + 1) * 86_400_000).toISOString() };
    state.deliveredSales.add("polar:sale_contact_1");
    await expect(processBillingWebhookUseCase({ headers: {}, body: "" }, [adapter(makeSale())])).resolves.toBeUndefined();
    expect(state.saleContactReads).toBe(0);
  });

  it("missing buyer email (non-deferred provider): keeps today's 422 pre-write refusal", async () => {
    await expect(
      processBillingWebhookUseCase({ headers: {}, body: "" }, [adapter(makeSale({ buyerEmail: undefined }))]),
    ).rejects.toBeInstanceOf(WebhookValidationError);
    expect(state.orderWrites).toHaveLength(0);
    expect(deliverSaleForWebhook).not.toHaveBeenCalled();
    expect(state.saleContactReads).toBe(0);
    expect(state.saleContactUpserts).toHaveLength(0);
  });

  it("missing buyer email (deferred provider paddle): books sale, skips contact, delivery blocks with 422", async () => {
    vi.mocked(deliverSaleForWebhook).mockRejectedValueOnce(new DeliveryBlockedError("no_email", "sale_contact_1"));

    await expect(
      processBillingWebhookUseCase({ headers: {}, body: "" }, [adapter(makeSale({ providerName: "paddle", buyerEmail: undefined }))]),
    ).rejects.toMatchObject({ httpStatus: 422 });
    expect(state.orderWrites).toHaveLength(1);
    expect(state.saleContactReads).toBe(0);
    expect(state.saleContactUpserts).toHaveLength(0);
  });

  it("replay with same email is a no-op (no overwrite, no fault)", async () => {
    state.orderLookup = orderRow();
    state.existingContact = { buyer_email: NORMALIZED_EMAIL, email_hash: VALID_HASH };

    await expect(processBillingWebhookUseCase({ headers: {}, body: "" }, [adapter(makeSale())])).resolves.toBeUndefined();
    expect(state.saleContactUpserts).toHaveLength(0);
    expect(faultState.calls).toHaveLength(0);
  });

  it("replay with different email is NOT overwritten, reported to Sentry (no email), and does NOT throw 400", async () => {
    // The sale and the new address agree, so only the stored row can refuse it.
    state.existingContact = { buyer_email: LEAK_EMAIL, email_hash: LEAK_HASH };

    const res = await persistSaleContact({
      sale: recordedSale({ email_hash: OTHER_HASH }),
      buyerEmail: OTHER_EMAIL,
    });
    expect(res).toBe("conflict");
    expect(state.saleContactUpserts).toHaveLength(0);
    expect(faultState.calls).toHaveLength(1);
    expect(faultState.calls[0]!.err).toBeInstanceOf(SaleContactConflictError);
    expect(faultState.calls[0]!.context).toMatchObject({ area: "sale_contacts.conflict", level: "error", tags: { path: "email_changed", provider: "polar" } });
    expect(serializeAll(faultState.calls)).not.toContain("secret-buyer-991");
    expect(serializeAll(faultState.calls)).not.toContain(OTHER_EMAIL);
  });

  it.each([
    ["the same contact", { buyer_email: NORMALIZED_EMAIL, email_hash: VALID_HASH }, "unchanged", null],
    ["another email", { buyer_email: OTHER_EMAIL, email_hash: OTHER_HASH }, "conflict", "email_changed"],
  ])("two workers race and the other one stored %s first", async (_name, racing, outcome, path) => {
    state.racingContact = racing;
    expect(await persistSaleContact({ sale: recordedSale(), buyerEmail: NORMALIZED_EMAIL })).toBe(outcome);
    expect(state.existingContact).toEqual(racing);
    expect(faultState.calls.map((call) => (call.context as { tags: { path: string } }).tags.path)).toEqual(path ? [path] : []);
    expect(serializeAll(faultState.calls)).not.toContain(OTHER_EMAIL);
  });

  it("a write that leaves no row is reported and retried, never called saved", async () => {
    state.contactVanishes = true;
    await expect(persistSaleContact({ sale: recordedSale(), buyerEmail: NORMALIZED_EMAIL })).rejects.toThrow("sale_contacts write failed");
    expect(faultState.calls).toHaveLength(1);
  });

  it("replay with different stored email_hash is NOT overwritten and returns conflict", async () => {
    state.existingContact = { buyer_email: NORMALIZED_EMAIL, email_hash: OTHER_HASH };

    const res = await persistSaleContact({ sale: recordedSale(), buyerEmail: NORMALIZED_EMAIL });
    expect(res).toBe("conflict");
    expect(state.saleContactUpserts).toHaveLength(0);
    expect(faultState.calls[0]!.context).toMatchObject({ area: "sale_contacts.conflict", tags: { path: "hash_changed", provider: "polar" } });
  });

  it("orders.email_hash mismatch refuses write, reports conflict (no email), and does NOT throw", async () => {
    const res = await persistSaleContact({
      sale: recordedSale({ email_hash: OTHER_HASH }),
      buyerEmail: LEAK_EMAIL,
    });
    expect(res).toBe("conflict");
    expect(state.saleContactReads).toBe(0);
    expect(state.saleContactUpserts).toHaveLength(0);
    expect(faultState.calls[0]!.context).toMatchObject({ area: "sale_contacts.conflict", tags: { path: "hash_mismatch", provider: "polar" } });
    expect(serializeAll(faultState.calls)).not.toContain("secret-buyer-991");
  });

  it("saves the contact of a sale booked before its email arrived (no orders.email_hash)", async () => {
    const res = await persistSaleContact({ sale: recordedSale({ email_hash: undefined }), buyerEmail: NORMALIZED_EMAIL });
    expect(res).toBe("inserted");
    expect(state.saleContactUpserts).toHaveLength(1);
    expect(faultState.calls).toHaveLength(0);
  });

  it("an invalid email on a delivered sale is reported without the email and does NOT throw", async () => {
    const res = await persistSaleContact({ sale: recordedSale(), buyerEmail: "secret-buyer-991-no-at-sign" });
    expect(res).toBe("conflict");
    expect(state.saleContactUpserts).toHaveLength(0);
    expect(faultState.calls).toHaveLength(1);
    expect(faultState.calls[0]!.context).toMatchObject({ area: "sale_contacts.conflict", tags: { path: "invalid_contact" } });
    expect(serializeAll(faultState.calls)).not.toContain("secret-buyer-991");
  });

  it("never leaks buyer email in logs, Sentry payloads, or errors across all failure modes", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const errors: unknown[] = [];

    // 1. read error containing email
    state.saleContactReadError = { code: "42P01", message: `relation missing for ${LEAK_EMAIL}` };
    await persistSaleContact({ sale: recordedSale({ email_hash: LEAK_HASH }), buyerEmail: LEAK_EMAIL }).catch((e) => errors.push(e));
    state.saleContactReadError = null;

    // 2. read timeout containing email
    state.saleContactReadThrow = new DOMException(`aborted ${LEAK_EMAIL}`, "AbortError");
    await persistSaleContact({ sale: recordedSale({ email_hash: LEAK_HASH }), buyerEmail: LEAK_EMAIL }).catch((e) => errors.push(e));
    state.saleContactReadThrow = null;

    // 3. upsert error containing email (no code branch)
    state.saleContactUpsertError = { message: `failing row (${LEAK_EMAIL})` };
    await persistSaleContact({ sale: recordedSale({ email_hash: LEAK_HASH }), buyerEmail: LEAK_EMAIL }).catch((e) => errors.push(e));
    state.saleContactUpsertError = null;

    // 4. client creation error containing email
    state.createClientError = new Error(`bad client for ${LEAK_EMAIL}`);
    await persistSaleContact({ sale: recordedSale({ email_hash: LEAK_HASH }), buyerEmail: LEAK_EMAIL }).catch((e) => errors.push(e));
    state.createClientError = null;

    // 5. confirm error containing email
    state.saleContactConfirmError = { code: "57014", message: `timeout ${LEAK_EMAIL}` };
    await saleContactRecorded("polar", "sale_contact_1").catch((e) => errors.push(e));
    state.saleContactConfirmError = null;

    // 6. schema failure with malformed email containing marker
    try {
      parseSaleContact({ provider: "polar", saleId: "s1", buyerEmail: "secret-buyer-991-bad" });
    } catch (e) {
      errors.push(e);
    }

    const dump = serializeAll([errSpy.mock.calls, warnSpy.mock.calls, faultState.calls, errors]);
    expect(errors.length).toBeGreaterThanOrEqual(6);
    expect(dump).not.toContain("secret-buyer-991");
    expect(dump).not.toContain("@example.test");
  });

  it("parseSaleContact validates schema without echoing input", () => {
    expect(parseSaleContact({ provider: "polar", saleId: "s1", buyerEmail: SAMPLE_EMAIL })).toEqual({
      provider: "polar",
      sale_id: "s1",
      buyer_email: NORMALIZED_EMAIL,
      email_hash: VALID_HASH,
    });
    expect(() => parseSaleContact({ provider: "", saleId: "s1", buyerEmail: NORMALIZED_EMAIL })).toThrow(OrderSchemaError);
    // orders.sale_id has no length cap, so a long id must not lose its contact.
    expect(parseSaleContact({ provider: "polar", saleId: "x".repeat(129), buyerEmail: NORMALIZED_EMAIL }).sale_id).toHaveLength(129);
    expect(() => parseSaleContact({ provider: "polar", saleId: "s1", buyerEmail: "not-an-email" })).toThrow(OrderSchemaError);
    expect(() => parseSaleContact({ provider: "polar", saleId: "s1", buyerEmail: "@example.com" })).toThrow(OrderSchemaError);
  });

  it("handles unconfigured Supabase on money path (throws) and non-money path (warns and returns skipped/true)", async () => {
    vi.stubEnv("SUPABASE_URL", "");
    vi.stubEnv("SUPABASE_SECRET_KEY", "");
    vi.stubEnv("NODE_ENV", "production");

    await expect(
      persistSaleContact({ sale: recordedSale(), buyerEmail: NORMALIZED_EMAIL }),
    ).rejects.toMatchObject({ alreadyReported: true });
    await expect(saleContactRecorded("polar", "sale_contact_1")).rejects.toMatchObject({ alreadyReported: true });

    const prevVercelEnv = process.env.VERCEL_ENV;
    const prevLambda = process.env.AWS_LAMBDA_FUNCTION_NAME;
    try {
      vi.stubEnv("NODE_ENV", "test");
      delete process.env.VERCEL_ENV;
      delete process.env.AWS_LAMBDA_FUNCTION_NAME;
      await expect(persistSaleContact({ sale: recordedSale(), buyerEmail: NORMALIZED_EMAIL })).resolves.toBe("skipped");
      await expect(saleContactRecorded("polar", "sale_contact_1")).resolves.toBe(true);
    } finally {
      if (prevVercelEnv !== undefined) process.env.VERCEL_ENV = prevVercelEnv;
      if (prevLambda !== undefined) process.env.AWS_LAMBDA_FUNCTION_NAME = prevLambda;
    }
  });

  it("saleContactRecorded handles client failure, aborted signal, and non-code error", async () => {
    const controller = new AbortController();
    controller.abort();
    state.saleContactReadError = { message: "aborted by caller" };
    await expect(saleContactRecorded("polar", "sale_contact_1", controller.signal)).rejects.toMatchObject({
      httpStatus: 503,
      alreadyReported: true,
    });
    state.saleContactReadError = null;

    state.createClientError = new Error("boom");
    await expect(saleContactRecorded("polar", "sale_contact_1")).rejects.toMatchObject({ alreadyReported: true });
    state.createClientError = null;

    await expect(saleContactRecorded("polar", "sale_contact_1")).resolves.toBe(false);
    state.existingContact = { sale_id: "sale_contact_1" };
    await expect(saleContactRecorded("polar", "sale_contact_1")).resolves.toBe(true);
  });

  it("handles non-Error throws on read/upsert without leaking", async () => {
    state.saleContactReadThrow = `raw string with ${LEAK_EMAIL}`;
    await expect(persistSaleContact({ sale: recordedSale({ email_hash: LEAK_HASH }), buyerEmail: LEAK_EMAIL })).rejects.toMatchObject({
      alreadyReported: true,
    });
    expect(serializeAll(faultState.calls)).not.toContain("secret-buyer-991");
  });

  describe("storedBuyerEmail", () => {
    const read = () => storedBuyerEmail("whop", "sale_contact_1");

    it("gives the stored address, and null when there is none", async () => {
      state.existingContact = { buyer_email: "buyer@example.com" };
      await expect(read()).resolves.toBe("buyer@example.com");
      state.existingContact = null;
      await expect(read()).resolves.toBeNull();
      expect(faultState.calls).toHaveLength(0);
    });

    it("a database fault is retryable, reported once, and never shows the address", async () => {
      state.saleContactReadError = { code: "08006", message: "row of buyer@example.com" };
      const err: unknown = await read().catch((e: unknown) => e);
      expect(err).toMatchObject({ alreadyReported: true });
      expect(faultState.calls).toHaveLength(1);
      expect(inspect([err, faultState.calls], { depth: 9 })).not.toContain("buyer@example.com");
    });

    it("without a database it throws, so the job is tried again and no buyer is taken for one without an address", async () => {
      vi.stubEnv("SUPABASE_URL", "");
      vi.stubEnv("SUPABASE_SECRET_KEY", "");
      vi.stubEnv("NODE_ENV", "test");
      await expect(read()).rejects.toThrow("sale contact store unavailable");
    });
  });
});

describe("contactPeriodOver", () => {
  it.each([
    ["one millisecond before the end", -1, false],
    ["exactly at the end, as in the purge", 0, false],
    ["one millisecond later", 1, true],
  ])("%s of the retention period", (_name, ms, over) => {
    const soldAt = Date.parse("2026-01-01T00:00:00.000Z");
    vi.useFakeTimers({ now: soldAt + GLOBAL.retention.buyer_contact_days * 86_400_000 + ms });
    try {
      expect(contactPeriodOver({ ts: "2026-01-01T02:00:00+02:00" } as SaleRecord)).toBe(over);
    } finally {
      vi.useRealTimers();
    }
  });
});
