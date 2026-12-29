import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import type { SupabaseClient } from "@supabase/supabase-js";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// The daily deletion keeps a buyer's contact while a refund or a refused delivery is recent. It finds those in audit_log by event name,
// provider and sale id. Here the rows come from the code that writes them, so a renamed event or field fails this test. Rows written
// by hand would still match while the live deletion silently stopped holding contacts (PR 206 and 214 reviews).
type AuditRow = { event: string; details: Record<string, unknown> };
const rows = vi.hoisted(() => [] as AuditRow[]);
const client = vi.hoisted(() => {
  const write = (row: AuditRow) => {
    rows.push(row);
    return Object.assign(Promise.resolve({ error: null }), { abortSignal: async () => ({ error: null }) });
  };
  return { from: () => ({ insert: write, upsert: write }) };
});
vi.mock("@supabase/supabase-js", () => ({ createClient: () => client }));
vi.mock("../../../payments/src/supabase_admin.ts", () => ({ getSupabaseAdmin: async () => client }));

import { flagRefundForManualReview } from "../../../payments/src/ledger.ts";
import { markSaleRefunded, recordRefundPart } from "../../../payments/src/refund_mark.ts";
import { GLOBAL } from "../../../payments/src/settings_registry.ts";
import { createWebhookHandler } from "../../../web/app/api/billing/webhook/handler.ts";

const migration = (name: string) => readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../supabase/migrations", name), "utf8");
const SALE = "pay_hold_1";
const DAYS = GLOBAL.retention.buyer_contact_days;
const sb = client as unknown as SupabaseClient;
const signal = new AbortController().signal;

/** Sends a notice through the real handler, on a rail that is on or switched off. */
async function deliver(result: unknown, switchedOff: boolean, notice: object = { type: "refund.created", data: { id: "rf_1", payment_id: SALE } }) {
  const rail = { providerName: "whop", canHandleWebhook: () => true, parseAndValidateWebhook: async () => result } as never;
  const handler = createWebhookHandler(() => (switchedOff ? [] : [rail]), () => (switchedOff ? [rail] : []), "whop");
  const body = JSON.stringify(notice);
  const res = await handler(new Request("https://expanpress.com/api/billing/webhook/whop", { method: "POST", body }) as never);
  expect(res.status).toBe(200);
}

let db: PGlite;

beforeAll(async () => {
  db = new PGlite();
  await db.exec(`
    create role anon nologin;
    create role authenticated nologin;
    create role service_role nologin;
    create schema if not exists auth;
    create function auth.role() returns text language sql as $$ select current_user::text $$;
    create function auth.uid() returns uuid language sql as $$ select null::uuid $$;
    create table public.creator_users (user_id uuid, creator_id uuid);
    create table public.audit_log (at timestamptz not null default now(), event text not null, details jsonb not null default '{}', idempotency_key text unique);
  `);
  for (const name of ["20260927000200_orders_ledger.sql", "20261003000200_orders_refund_reversal.sql", "20261116170055_delivery_single_send_guard.sql", "20261118120000_delivery_claim_link.sql", "20261223210000_sale_contacts.sql", "20261227050000_unlink_expired_buyers.sql", "20261227160000_hold_lost_disputes.sql", "20261227210000_delete_buyer_data.sql", "20261229090000_hold_only_for_money_back.sql", "20261229100000_delete_buyer_data_every_row.sql"]) {
    await db.exec(migration(name));
  }
});

afterAll(async () => {
  await db.close();
  vi.unstubAllEnvs();
});

beforeEach(async () => {
  rows.length = 0;
  vi.stubEnv("SUPABASE_URL", "https://supabase.test");
  vi.stubEnv("SUPABASE_SECRET_KEY", "test-only-not-a-secret");
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  await db.exec("truncate public.sale_contacts, public.audit_log, public.orders");
  await db.query(
    `insert into public.orders (provider, sale_id, product_id, creator_id, amount_usd, creator_split_pct, creator_split_usd, our_split_usd, email_hash, occurred_at)
     values ('whop', $1, 'p1', 'c1', 9, 50, 4.5, 4.5, $2, now() - make_interval(days => $3))`,
    [SALE, "a".repeat(64), DAYS + 1],
  );
  await db.query(
    "insert into public.sale_contacts (provider, sale_id, buyer_email, email_hash, captured_at) values ('whop', $1, 'buyer@example.test', $2, now() - make_interval(days => $3))",
    [SALE, "a".repeat(64), DAYS + 1],
  );
});

const purge = async () => (await db.query<{ n: number }>("select public.purge_expired_sale_contacts($1) as n", [DAYS])).rows[0].n;

const link = async () => (await db.query<{ email_hash: string | null }>("select email_hash from public.orders")).rows.map((row) => row.email_hash);

describe("the rows our own code writes hold the buyer's contact and the sale's link to the buyer", () => {
  it("control: with no row, the expired contact is deleted, and so is the link", async () => {
    expect(await purge()).toBe(1);
    expect(await link()).toEqual([null]);
  });

  it.each([
    ["SALE_REFUNDED", () => markSaleRefunded(sb, "whop", SALE, signal)],
    ["SALE_REFUND_PART", () => recordRefundPart(sb, "whop", SALE, "rf_1", { amount: 5, currency: "usd" }, signal)],
    ["SALE_DISPUTE_LOST", () => recordRefundPart(sb, "whop", SALE, "dspt_1", { amount: 9, currency: "usd" }, signal, "dispute")],
    [
      "MANUAL_REVIEW_REQUIRED_REFUND",
      () =>
        flagRefundForManualReview({
          provider: "whop", sale_id: SALE, refund_id: "rf_1", reason: "amount_mismatch", refund_cents: 500, sale_cents: 900, creator_id: null, occurred_at: "2026-12-01T00:00:00.000Z",
        }),
    ],
    ["WEBHOOK_TERMINAL_REJECT", () => deliver({ isValid: false, error: "bad", httpStatus: 422 }, false)],
    ["WEBHOOK_PROVIDER_SWITCHED_OFF", () => deliver({ isValid: false, error: "bad", httpStatus: 400 }, true)],
  ])("%s", async (event, write) => {
    await write();
    expect(rows.map((row) => row.event)).toEqual([event]);
    for (const row of rows) await db.query("insert into public.audit_log (event, details) values ($1, $2)", [row.event, JSON.stringify(row.details)]);
    expect(await purge()).toBe(0);
    expect(await link()).toEqual(["a".repeat(64)]);
  });

  it("a refund notice without an id of its own holds too", async () => {
    await deliver({ isValid: false, error: "bad", httpStatus: 422 }, false, { type: "refund.created", data: { id: " ", payment_id: SALE } });
    for (const row of rows) await db.query("insert into public.audit_log (event, details) values ($1, $2)", [row.event, JSON.stringify(row.details)]);
    expect(await purge()).toBe(0);
  });

  it.each([
    ["refused", { isValid: false, error: "bad", httpStatus: 422 }, false],
    ["from a provider that is switched off", { isValid: false, error: "bad", httpStatus: 400 }, true],
  ])("a sale notice %s is no refund and no dispute: it holds nothing", async (_name, result, switchedOff) => {
    await deliver(result, switchedOff, { type: "payment.succeeded", data: { id: SALE } });
    expect(rows).toHaveLength(1);
    for (const row of rows) await db.query("insert into public.audit_log (event, details) values ($1, $2)", [row.event, JSON.stringify(row.details)]);
    expect(await purge()).toBe(1);
    expect(await link()).toEqual([null]);
  });
});
