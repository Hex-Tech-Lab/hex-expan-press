import path from "node:path";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { noMarkedSales } from "../../src/use_cases/billing/__tests__/support/sale_contacts_table.ts";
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
  storeMode: "ok" as "ok" | "fails" | "times_out" | "deleted",
  saleContactReads: 0,
  saleContactUpserts: 0,
  existingContact: null as Record<string, unknown> | null,
  orderLookup: null as Record<string, unknown> | null,
  delivered: 0,
}));

vi.mock("@supabase/supabase-js", () => ({
  createClient: () => ({
    from: (table: string) => {
      if (table === "sale_artifacts") return noMarkedSales();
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
              if (state.storeMode === "deleted") return { data: null, error: { code: "XBD01", message: "deleted on request" } };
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

// These cases are about something else: every book here may be sold (payments/test/sale_block.test.ts has the rule).
vi.mock("../src/sale_block.ts", () => ({ reportSaleOfBlockedBook: async () => undefined }));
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
import { assertLaunchConsents } from "../src/launch_gate.ts";
import { GLOBAL } from "../src/settings_registry.ts";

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

bookingSwitchesOn();

const here = path.dirname(fileURLToPath(import.meta.url));
const mig = (name: string) => readFileSync(path.resolve(here, "../../supabase/migrations", name), "utf8");
const DAY_MS = 86_400_000;
const PW_NOW = new Date("2029-06-01T12:00:00.000Z");
const WINDOW_DAYS = GLOBAL.retention.buyer_contact_days;
const PW_SHA = "a".repeat(64);
let pg: PGlite;

beforeAll(async () => {
  pg = new PGlite();
  await pg.exec(`
    create role anon nologin;
    create role authenticated nologin;
    create role service_role nologin;
    create schema if not exists auth;
    create function auth.role() returns text language sql as $$ select current_user::text $$;
    create function auth.uid() returns uuid language sql as $$ select null::uuid $$;
    create table public.creator_users (user_id uuid, creator_id uuid);
    create table public.audit_log (at timestamptz not null default now(), event text not null, details jsonb not null default '{}', idempotency_key text unique);
  `);
  await pg.exec(mig("20260927000200_orders_ledger.sql"));
  await pg.exec(mig("20261003000200_orders_refund_reversal.sql"));
  await pg.exec(mig("20261116170055_delivery_single_send_guard.sql"));
  await pg.exec(mig("20261118120000_delivery_claim_link.sql"));
  await pg.exec(mig("20261223210000_sale_contacts.sql"));
  await pg.exec(mig("20261227050000_unlink_expired_buyers.sql"));
  await pg.exec(mig("20261227160000_hold_lost_disputes.sql"));
  await pg.exec(mig("20261227210000_delete_buyer_data.sql"));
  await pg.exec(mig("20261229090000_hold_only_for_money_back.sql"));
  await pg.exec(mig("20261229100000_delete_buyer_data_every_row.sql"));
});

afterAll(async () => {
  await pg.close();
});

const ageIso = (kind: string): string => {
  if (kind === "inside") return new Date(PW_NOW.getTime() - 10 * DAY_MS).toISOString();
  if (kind === "exact") return new Date(PW_NOW.getTime() - WINDOW_DAYS * DAY_MS).toISOString();
  return new Date(PW_NOW.getTime() - (WINDOW_DAYS + 1) * DAY_MS).toISOString();
};

/** Activity at the exact cutoff still keeps the contact (the SQL compares with >=). */
const holds = (kind: string): boolean => kind === "inside" || kind === "exact";

const launchFetchFor = (mode: string): typeof fetch => {
  const okJson = (body: unknown) =>
    new Response(JSON.stringify(body), { status: 200, headers: { "content-range": Array.isArray(body) && body.length ? `0-${body.length - 1}/${body.length}` : "*/0" } });
  return (async (url: string | URL | Request) => {
    const target = String(url);
    if (target.includes("/rest/v1/sale_contacts")) {
      if (mode === "missing") return new Response(JSON.stringify({ code: "PGRST205" }), { status: 404 });
      if (mode === "unreadable") return new Response("boom", { status: 500 });
      return okJson([]);
    }
    if (target.includes("/rest/v1/products")) return okJson([{ id: "p1", creator_id: "cr1", release_sha256: PW_SHA }]);
    if (target.includes("/rest/v1/creators")) return okJson([{ is_house: true }]);
    if (target.includes("/rest/v1/house_release_pins")) return okJson([{ sha256: PW_SHA }]);
    if (target.includes("/rest/v1/creator_terms")) return okJson([{ creator_split_pct: "0.00", effective_from: "2026-01-01T00:00:00Z" }]);
    throw new Error(`unexpected URL: ${target}`);
  }) as unknown as typeof fetch;
};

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
    let refusedAsDeleted = 0;

    for (const [idx, row] of rows.entries()) {
      rmSync(sandbox.salesFile, { force: true });
      faultCalls.length = 0;
      state.saleContactReads = 0;
      state.saleContactUpserts = 0;
      state.delivered = 0;
      switchState.enabled = row.switch === "on";
      state.storeMode = row.contact_store as typeof state.storeMode;

      const saleId = `pw_sale_${idx}`;
      const past = row.sale_age === "past";
      const deleted = row.contact_store === "deleted";
      const soldAt = new Date(Date.now() - (past ? WINDOW_DAYS + 1 : 1) * 86_400_000).toISOString();
      if (row.sale === "replayed") {
        state.orderLookup = {
          occurred_at: soldAt,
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
          email_hash: past || deleted ? null : STORED_HASH,
          attribution_id: null,
          buyer_email_consent: null,
          provider_adjustment_id: null,
        };
        state.existingContact = past || deleted ? null : { buyer_email: STORED_EMAIL, email_hash: STORED_HASH };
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
        occurredAt: soldAt,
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

      // Past the retention period the buyer is not stored again, whatever the store would answer.
      if (past) {
        expect(thrown, label).toBeNull();
        expect(state.saleContactReads, label).toBe(0);
        expect(state.saleContactUpserts, label).toBe(0);
        expect(faultCalls, label).toHaveLength(0);
        continue;
      }

      // The buyer asked for deletion: the repeated event is answered as done, stores nothing and reports nothing.
      if (deleted) {
        expect(thrown, label).toBeNull();
        expect(state.saleContactUpserts, label).toBe(1);
        expect(state.existingContact, label).toBeNull();
        expect(faultCalls, label).toHaveLength(0);
        refusedAsDeleted += 1;
        continue;
      }

      // Any mismatched orders.email_hash (new or replayed) is caught before DB read, reported, and does not throw.
      if (row.email === "changed") {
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
    expect(refusedAsDeleted).toBeGreaterThan(0);
  });

  it("satisfies retention and launch-refusal factors for every generated row", async () => {
    const tsvPath = fileURLToPath(new URL("../../docs/testing/pairwise/sale_contacts_capture.rows.tsv", import.meta.url));
    const [headerLine, ...lines] = readFileSync(tsvPath, "utf8").trim().split(/\r?\n/);
    const cols = headerLine.split("\t");
    const rows = lines.map((line) => Object.fromEntries(line.split("\t").map((v, i) => [cols[i], v])));
    vi.stubEnv("SUPABASE_URL", "https://db.invalid");

    for (const [idx, row] of rows.entries()) {
      const label = JSON.stringify(row);
      // Launch refusal check.
      switchState.enabled = row.switch === "on";
      if (row.switch === "off") {
        await expect(assertLaunchConsents("p1", launchFetchFor(row.launch_contacts)), label).rejects.toThrow(/buyer contact capture is off/);
      } else if (row.launch_contacts === "missing") {
        await expect(assertLaunchConsents("p1", launchFetchFor(row.launch_contacts)), label).rejects.toThrow(/sale_contacts table is missing/);
      } else if (row.launch_contacts === "unreadable") {
        await expect(assertLaunchConsents("p1", launchFetchFor(row.launch_contacts)), label).rejects.toThrow(/sale_contacts table is unreadable/);
      } else {
        await expect(assertLaunchConsents("p1", launchFetchFor(row.launch_contacts)), label).resolves.toBeUndefined();
      }

      // Retention purge check in real PGlite.
      await pg.exec("truncate public.sale_contacts, public.orders, public.audit_log");
      const saleId = `ret_${idx}`;
      await pg.query(
        "insert into public.sale_contacts (provider, sale_id, buyer_email, email_hash, captured_at) values ('polar', $1, 'pw@example.test', $2, $3)",
        [saleId, STORED_HASH, ageIso(row.contact_age)],
      );
      if (row.latest_purchase !== "none") {
        await pg.query(
          `insert into public.orders
             (provider, sale_id, product_id, creator_id, amount_usd, creator_split_pct, creator_split_usd, our_split_usd, currency, event_type, email_hash, occurred_at)
           values ('polar', $1, 'p1', 'c1', 39, 50, 19.5, 19.5, 'usd', 'sale', $2, $3)`,
          [`${saleId}_p`, STORED_HASH, ageIso(row.latest_purchase)],
        );
      }
      if (row.adjustment_record === "refund_mark" || row.adjustment_record === "webhook_reject") {
        // A Whop refund never reaches orders: it leaves the refund mark, or the refused webhook's row.
        await pg.query("insert into public.audit_log (at, event, details) values ($1, $2, $3)", [
          ageIso(row.adjustment_hold),
          row.adjustment_record === "refund_mark" ? "SALE_REFUNDED" : "WEBHOOK_TERMINAL_REJECT",
          JSON.stringify({ provider: "polar", sale_id: saleId, ...(row.adjustment_record === "webhook_reject" ? { refund_id: "rf_1" } : {}) }),
        ]);
      } else if (row.adjustment_record === "orders") {
        await pg.query(
          `insert into public.orders
             (provider, sale_id, product_id, creator_id, amount_usd, creator_split_pct, creator_split_usd, our_split_usd, currency, event_type, email_hash, occurred_at)
           values ('polar', $1, 'p1', 'c1', 39, 50, -19.5, -19.5, 'usd', 'refund', $2, $3)`,
          [saleId, STORED_HASH, ageIso(row.adjustment_hold)],
        );
      }
      const expectedDeleted =
        row.contact_age === "past" && !holds(row.latest_purchase) && !holds(row.adjustment_hold) ? 1 : 0;
      const res = await pg.query<{ n: number }>("select public.purge_expired_sale_contacts($1, $2) as n", [WINDOW_DAYS, PW_NOW.toISOString()]);
      expect(res.rows[0].n, label).toBe(expectedDeleted);
      // The link to the buyer goes with the last thing that holds the sale. The purchase is another sale, without a contact of its own.
      const orderHashes = await pg.query<{ event_type: string; email_hash: string | null }>("select event_type, email_hash from public.orders");
      for (const o of orderHashes.rows) {
        const kept = holds(row.latest_purchase) || (o.event_type === "refund" && (holds(row.adjustment_hold) || row.contact_age !== "past"));
        expect(o.email_hash, `${label} ${o.event_type}`).toBe(kept ? STORED_HASH : null);
      }
    }
  });
});
