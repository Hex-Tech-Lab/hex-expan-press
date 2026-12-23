import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PaymentProviderPort, SaleCompletedEvent } from "../../src/domain/payments/payments.port.ts";
import { hashEmail } from "../src/provider.ts";
import { bookingSwitchesOn } from "../../src/use_cases/billing/__tests__/support/booking_switches.ts";

const sandbox = await vi.hoisted(async () => {
  const { mkdtempSync: mkdir } = await import("node:fs");
  const { tmpdir: tmp } = await import("node:os");
  const { join: joinPath } = await import("node:path");
  const dir = mkdir(joinPath(tmp(), "sale-contacts-pairwise-"));
  return { dir, salesFile: joinPath(dir, "sales.jsonl") };
});

const faultCalls = vi.hoisted(() => [] as Array<{ err: unknown; context: Record<string, unknown> }>);
vi.mock("../src/fault_reporter.ts", () => ({
  reportPaymentFault: vi.fn((err: unknown, context: Record<string, unknown>) => {
    faultCalls.push({ err, context });
  }),
}));

const switchState = vi.hoisted(() => ({ enabled: false }));
vi.mock("../src/settings_registry.ts", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../src/settings_registry.ts")>();
  return {
    ...orig,
    GLOBAL: { ...orig.GLOBAL, paths: { ...orig.GLOBAL.paths, sales_ledger: sandbox.salesFile } },
    saleContactsCaptureOn: () => switchState.enabled,
  };
});

const state = vi.hoisted(() => ({
  storeMode: "ok" as "ok" | "fails" | "times_out",
  saleContactReads: 0,
  saleContactUpserts: 0,
  existingContact: null as Record<string, unknown> | null,
  orderLookup: null as Record<string, unknown> | null,
  delivered: 0,
}));

vi.mock("@supabase/supabase-js", () => ({
  createClient: () => ({
    from: (table: string) => {
      if (table === "sale_contacts") {
        const chain = {
          eq: () => chain,
          abortSignal: () => chain,
          maybeSingle: async () => {
            state.saleContactReads += 1;
            if (state.storeMode === "fails") return { data: null, error: { code: "08006", message: "db down" } };
            if (state.storeMode === "times_out") throw new DOMException("timed out", "TimeoutError");
            return { data: state.existingContact, error: null };
          },
        };
        return {
          select: () => chain,
          upsert: (row: Record<string, unknown>) => {
            const exec = async () => {
              state.saleContactUpserts += 1;
              if (state.storeMode === "fails") return { error: { code: "08006", message: "db down" } };
              if (state.storeMode === "times_out") throw new DOMException("timed out", "TimeoutError");
              if (!state.existingContact) state.existingContact = { ...row };
              return { error: null };
            };
            const p = exec();
            return Object.assign(p, { abortSignal: () => exec() });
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
            state.orderLookup = { ...row };
            return { error: null };
          },
          insert: async (row: Record<string, unknown>) => {
            state.orderLookup = { ...row };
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

vi.mock("../src/delivery.ts", () => ({
  deliverSaleForWebhook: vi.fn(async () => {
    state.delivered += 1;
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
    withIdempotencyLock: async (_key: string, fn: (fence?: number) => Promise<unknown>) => fn(1),
    resolveProductByAlias: () =>
      Promise.resolve({ productId: "p1", creatorHandle: "c1", currency: "USD", checkoutMode: "live" as const }),
  };
});

import { processBillingWebhookUseCase } from "../../src/use_cases/billing/process_billing_webhook.ts";

const STORED_EMAIL = "stored-buyer@example.test";
const STORED_HASH = hashEmail(STORED_EMAIL);
const CHANGED_EMAIL = "changed-buyer@example.test";

function adapter(event: SaleCompletedEvent): PaymentProviderPort {
  return {
    providerName: event.providerName,
    canHandleWebhook: () => true,
    parseAndValidateWebhook: async () => ({ isValid: true, event }),
    createCheckout: undefined as never,
  } as unknown as PaymentProviderPort;
}

bookingSwitchesOn();

describe("sale_contacts_capture pairwise (PICT)", () => {
  beforeEach(() => {
    rmSync(sandbox.salesFile, { force: true });
    faultCalls.length = 0;
    state.saleContactReads = 0;
    state.saleContactUpserts = 0;
    state.existingContact = null;
    state.orderLookup = null;
    state.delivered = 0;
    vi.stubEnv("SUPABASE_SECRET_KEY", "unit-test-key");
    vi.stubEnv("HEX_SALES_FILE", join(sandbox.dir, "sales.jsonl"));
    vi.stubEnv("HEX_AUDIT_FILE", join(sandbox.dir, "audit.jsonl"));
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("satisfies every generated row in docs/testing/pairwise/sale_contacts_capture.rows.tsv", async () => {
    const tsvPath = fileURLToPath(new URL("../../docs/testing/pairwise/sale_contacts_capture.rows.tsv", import.meta.url));
    const [headerLine, ...lines] = readFileSync(tsvPath, "utf8").trim().split(/\r?\n/);
    const cols = headerLine.split("\t");
    const rows = lines.map((line) => Object.fromEntries(line.split("\t").map((v, i) => [cols[i], v])));
    expect(rows.length).toBeGreaterThanOrEqual(9);

    for (const [idx, row] of rows.entries()) {
      rmSync(sandbox.salesFile, { force: true });
      faultCalls.length = 0;
      state.saleContactReads = 0;
      state.saleContactUpserts = 0;
      state.delivered = 0;
      switchState.enabled = row.switch === "on";
      state.storeMode = row.contact_store as "ok" | "fails" | "times_out";

      const saleId = `pw_sale_${idx}`;
      if (row.sale === "replayed") {
        state.orderLookup = {
          occurred_at: "2026-12-23T00:00:00.000Z",
          sale_id: saleId,
          provider: "polar",
          product_id: "p1",
          amount_usd: "39",
          creator_id: "c1",
          creator_split_pct: "50",
          creator_split_usd: "19.5",
          our_split_usd: "19.5",
          currency: "USD",
          event_type: "sale",
          email_hash: STORED_HASH,
          attribution_id: null,
          buyer_email_consent: null,
          provider_adjustment_id: null,
        };
        state.existingContact = { buyer_email: STORED_EMAIL, email_hash: STORED_HASH };
      } else {
        state.orderLookup = null;
        state.existingContact = null;
      }

      const buyerEmail = row.email === "missing" ? undefined : row.email === "same" ? STORED_EMAIL : CHANGED_EMAIL;
      const event: SaleCompletedEvent = {
        eventType: "sale_completed",
        providerName: "polar",
        saleId,
        productId: "p1",
        totalCents: 3900,
        currency: "USD",
        // For new + changed, orders.email_hash holds STORED_HASH while the email is CHANGED_EMAIL (hash mismatch).
        buyerEmailHash: STORED_HASH,
        buyerEmail,
        occurredAt: "2026-12-23T00:00:00.000Z",
        providerMode: "live",
        rawPayload: null,
      };

      const label = JSON.stringify(row);
      let thrown: unknown = null;
      try {
        await processBillingWebhookUseCase({ headers: {}, body: "" }, [adapter(event)]);
      } catch (err) {
        thrown = err;
      }

      // Missing buyer email on a non-deferred provider keeps today's 422 pre-write refusal regardless of switch.
      if (row.email === "missing") {
        expect((thrown as { httpStatus?: number })?.httpStatus, label).toBe(422);
        expect(state.saleContactReads, label).toBe(0);
        expect(state.saleContactUpserts, label).toBe(0);
        expect(state.delivered, label).toBe(0);
        continue;
      }

      // Switch off: zero calls to sale_contacts and succeeds regardless of contact store state.
      if (row.switch === "off") {
        expect(thrown, label).toBeNull();
        expect(state.saleContactReads, label).toBe(0);
        expect(state.saleContactUpserts, label).toBe(0);
        expect(state.delivered, label).toBe(1);
        continue;
      }

      // Switch on: delivery always runs before contact write.
      expect(state.delivered, label).toBe(1);

      // New sale with mismatched orders.email_hash is caught before DB read, reported, and does not throw.
      if (row.sale === "new" && row.email === "changed") {
        expect(thrown, label).toBeNull();
        expect(state.saleContactReads, label).toBe(0);
        expect(state.saleContactUpserts, label).toBe(0);
        expect(faultCalls.some((c) => c.context.area === "sale_contacts.conflict"), label).toBe(true);
        continue;
      }

      if (row.contact_store === "fails") {
        expect(thrown, label).toBeInstanceOf(Error);
        expect((thrown as { alreadyReported?: boolean })?.alreadyReported, label).toBe(true);
        expect(faultCalls.length, label).toBe(1);
        continue;
      }

      if (row.contact_store === "times_out") {
        expect((thrown as { httpStatus?: number })?.httpStatus, label).toBe(503);
        expect((thrown as { alreadyReported?: boolean })?.alreadyReported, label).toBe(true);
        expect(faultCalls.length, label).toBe(1);
        continue;
      }

      // ok
      expect(thrown, label).toBeNull();
      if (row.sale === "replayed" && row.email === "changed") {
        expect(state.saleContactUpserts, label).toBe(0);
        expect(state.existingContact?.buyer_email, label).toBe(STORED_EMAIL);
        expect(faultCalls.some((c) => c.context.area === "sale_contacts.conflict"), label).toBe(true);
      } else if (row.sale === "replayed" && row.email === "same") {
        expect(state.saleContactUpserts, label).toBe(0);
        expect(faultCalls, label).toHaveLength(0);
      } else {
        expect(state.saleContactUpserts, label).toBe(1);
        expect(faultCalls, label).toHaveLength(0);
      }
    }
  });
});
