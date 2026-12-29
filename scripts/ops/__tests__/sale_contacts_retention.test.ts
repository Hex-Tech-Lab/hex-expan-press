import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { GLOBAL } from "../../../payments/src/settings_registry.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const mig = (name: string) => readFileSync(path.resolve(here, "../../../supabase/migrations", name), "utf8");

const DAY_MS = 86_400_000;
const NOW = new Date("2029-06-01T12:00:00.000Z");
const WINDOW_DAYS = GLOBAL.retention.buyer_contact_days;
const BUYER_A = "a".repeat(64);
const BUYER_B = "b".repeat(64);
const atAgeMs = (ms: number) => new Date(NOW.getTime() - ms).toISOString();
const atAgeDays = (days: number) => atAgeMs(days * DAY_MS);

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
    -- The columns of 20260926000000_creator_portal.sql that the purge reads.
    create table public.audit_log (at timestamptz not null default now(), event text not null, details jsonb not null default '{}', idempotency_key text unique);
  `);
  await db.exec(mig("20260927000200_orders_ledger.sql"));
  await db.exec(mig("20261003000200_orders_refund_reversal.sql"));
  await db.exec(mig("20261116170055_delivery_single_send_guard.sql"));
  await db.exec(mig("20261118120000_delivery_claim_link.sql"));
  await db.exec(mig("20261223210000_sale_contacts.sql"));
  await db.exec(mig("20261227050000_unlink_expired_buyers.sql"));
  await db.exec(mig("20261227160000_hold_lost_disputes.sql"));
  // Twice, because a migration must be repeatable.
  for (let i = 0; i < 2; i++) for (const name of ["20261227210000_delete_buyer_data.sql", "20261229090000_hold_only_for_money_back.sql", "20261229100000_delete_buyer_data_every_row.sql"]) await db.exec(mig(name));
});

afterAll(async () => {
  await db.close();
});

beforeEach(async () => {
  await db.exec("truncate public.sale_contacts, public.orders, public.audit_log, public.delivery_sends");
});

async function addOrder(
  saleId: string,
  eventType: "sale" | "refund" | "refund_reversal",
  emailHash: string | null,
  occurredAt: string,
  provider = "polar",
) {
  await db.query(
    `insert into public.orders
       (provider, sale_id, product_id, creator_id, amount_usd, creator_split_pct, creator_split_usd, our_split_usd, currency, event_type, email_hash, occurred_at)
     values ($1, $2, 'p1', 'c1', 39, 50, 19.5, 19.5, 'usd', $3, $4, $5)`,
    [provider, saleId, eventType, emailHash, occurredAt],
  );
}

async function addContact(saleId: string, email: string, emailHash: string, capturedAt: string, provider = "polar") {
  await db.query(
    `insert into public.sale_contacts (provider, sale_id, buyer_email, email_hash, captured_at)
     values ($1, $2, $3, $4, $5)`,
    [provider, saleId, email, emailHash, capturedAt],
  );
}

async function purge(days: number | null = WINDOW_DAYS, now: Date = NOW): Promise<number> {
  const { rows } = await db.query<{ n: number }>(
    "select public.purge_expired_sale_contacts($1, $2) as n",
    [days, now.toISOString()],
  );
  return rows[0].n;
}

async function remainingContacts(): Promise<string[]> {
  const { rows } = await db.query<{ sale_id: string }>(
    "select sale_id from public.sale_contacts order by sale_id",
  );
  return rows.map((r) => r.sale_id);
}

describe("purge_expired_sale_contacts (real PGlite)", () => {
  it("one buyer with an old and a new purchase keeps ALL contacts of that buyer", async () => {
    await addOrder("old", "sale", BUYER_A, atAgeDays(WINDOW_DAYS + 50));
    await addContact("old", "buyer-a@example.test", BUYER_A, atAgeDays(WINDOW_DAYS + 50));
    await addOrder("new", "sale", BUYER_A, atAgeDays(10));
    await addContact("new", "buyer-a@example.test", BUYER_A, atAgeDays(10));

    expect(await purge()).toBe(0);
    expect(await remainingContacts()).toEqual(["new", "old"]);
  });

  it("keeps a contact at exactly the retention window and deletes it 1 second past", async () => {
    await addOrder("exact", "sale", BUYER_A, atAgeDays(WINDOW_DAYS));
    await addContact("exact", "exact@example.test", BUYER_A, atAgeDays(WINDOW_DAYS));
    await addOrder("past", "sale", BUYER_B, atAgeMs(WINDOW_DAYS * DAY_MS + 1000));
    await addContact("past", "past@example.test", BUYER_B, atAgeMs(WINDOW_DAYS * DAY_MS + 1000));

    expect(await purge()).toBe(1);
    expect(await remainingContacts()).toEqual(["exact"]);
  });

  it.each([
    [0, 0],
    [1, 1],
  ])("a purchase %i ms past the cutoff deletes %i contacts of an expired sale", async (pastMs, deleted) => {
    await addContact("old", "buyer-a@example.test", BUYER_A, atAgeDays(WINDOW_DAYS + 50));
    await addOrder("later", "sale", BUYER_A, atAgeMs(WINDOW_DAYS * DAY_MS + pastMs));
    expect(await purge()).toBe(deleted);
  });

  it.each([
    ["past its time, with an expired sale", WINDOW_DAYS + 1, WINDOW_DAYS + 1, true],
    ["past its time, the contact is still kept", WINDOW_DAYS + 1, 1, false],
    ["young", 1, WINDOW_DAYS + 1, false],
  ])("a stuck encrypted message: %s", async (_name, messageAge, contactAge, cleared) => {
    await addOrder("s1", "sale", BUYER_A, atAgeDays(WINDOW_DAYS + 1));
    await addContact("s1", "buyer-a@example.test", BUYER_A, atAgeDays(contactAge));
    await db.query("insert into public.delivery_sends (provider, sale_id, send_kind, state, link_ciphertext, created_at) values ('polar', 's1', 'link', 'claimed', 'v2:secret', $1)", [atAgeDays(messageAge)]);
    await purge();
    const { rows } = await db.query<{ gone: boolean; state: string }>("select link_ciphertext is null as gone, state from public.delivery_sends");
    // An open claim without a message is sent again as new, so a cleared one is closed.
    expect(rows).toEqual([{ gone: cleared, state: cleared ? "sent" : "claimed" }]);
  });

  it.each([
    ["inside the window", 5, false],
    ["past the window", WINDOW_DAYS + 5, true],
  ])("a stuck encrypted message of a sale without a stored address, lost dispute %s", async (_name, holdAge, cleared) => {
    await addOrder("s1", "sale", null, atAgeDays(WINDOW_DAYS + 10));
    await db.query("insert into public.delivery_sends (provider, sale_id, send_kind, state, link_ciphertext, created_at) values ('polar', 's1', 'link', 'claimed', 'v2:secret', $1)", [atAgeDays(WINDOW_DAYS + 10)]);
    await db.query("insert into public.audit_log (event, details, at) values ('SALE_DISPUTE_LOST', '{\"provider\":\"polar\",\"sale_id\":\"s1\"}', $1)", [atAgeDays(holdAge)]);
    await purge();
    const { rows } = await db.query<{ gone: boolean }>("select link_ciphertext is null as gone from public.delivery_sends");
    expect(rows).toEqual([{ gone: cleared }]);
  });

  it("a newer purchase whose address is only in its contact keeps the older contact too", async () => {
    await addContact("old", "buyer-a@example.test", BUYER_A, atAgeDays(WINDOW_DAYS + 50));
    await addOrder("later", "sale", null, atAgeDays(2));
    await addContact("later", "buyer-a@example.test", BUYER_A, atAgeDays(2));
    expect(await purge()).toBe(0);
  });

  it("keeps a contact when its own captured_at is inside the window even if orders.occurred_at is older", async () => {
    await addOrder("s1", "sale", BUYER_A, atAgeDays(WINDOW_DAYS + 20));
    await addContact("s1", "buyer-a@example.test", BUYER_A, atAgeDays(10));

    expect(await purge()).toBe(0);
    expect(await remainingContacts()).toEqual(["s1"]);
  });

  it("holds a sale with a refund or reversal inside the window, releases it once older, and does not hold unrelated sales", async () => {
    await addOrder("held_refund", "sale", BUYER_A, atAgeDays(WINDOW_DAYS + 40));
    await addOrder("held_refund", "refund", BUYER_A, atAgeDays(100));
    await addContact("held_refund", "buyer-a@example.test", BUYER_A, atAgeDays(WINDOW_DAYS + 40));

    await addOrder("held_rev", "sale", BUYER_A, atAgeDays(WINDOW_DAYS + 40));
    await addOrder("held_rev", "refund_reversal", BUYER_A, atAgeDays(50));
    await addContact("held_rev", "buyer-a@example.test", BUYER_A, atAgeDays(WINDOW_DAYS + 40));

    await addOrder("unheld_same_buyer", "sale", BUYER_A, atAgeDays(WINDOW_DAYS + 40));
    await addContact("unheld_same_buyer", "buyer-a@example.test", BUYER_A, atAgeDays(WINDOW_DAYS + 40));

    await addOrder("released_refund", "sale", BUYER_B, atAgeDays(WINDOW_DAYS + 40));
    await addOrder("released_refund", "refund", BUYER_B, atAgeDays(WINDOW_DAYS + 1));
    await addContact("released_refund", "buyer-b@example.test", BUYER_B, atAgeDays(WINDOW_DAYS + 40));

    expect(await purge()).toBe(2);
    expect(await remainingContacts()).toEqual(["held_refund", "held_rev"]);

    // Running again at the same instant is idempotent.
    expect(await purge()).toBe(0);

    // After the adjustments age past the window, the held contacts are released.
    const later = new Date(NOW.getTime() + WINDOW_DAYS * DAY_MS);
    expect(await purge(WINDOW_DAYS, later)).toBe(2);
    expect(await remainingContacts()).toEqual([]);
  });

  it.each([
    ["SALE_REFUNDED", "whop", "s1", 0, true],
    ["SALE_REFUND_PART", "whop", "s1", 0, true],
    ["MANUAL_REVIEW_REQUIRED_REFUND", "whop", "s1", 0, true],
    ["WEBHOOK_TERMINAL_REJECT", "whop", "s1", 0, true, "rf_1"],
    ["WEBHOOK_PROVIDER_SWITCHED_OFF", "whop", "s1", 0, true, "rf_1"],
    // Without a refund id the notice was about something else.
    ["WEBHOOK_TERMINAL_REJECT", "whop", "s1", 0, false],
    ["WEBHOOK_PROVIDER_SWITCHED_OFF", "whop", "s1", 0, false],
    ["SALE_REFUNDED", "whop", "s1", 1, false],
    ["SALE_REFUNDED", "paddle", "s1", 0, false],
    ["SALE_REFUNDED", "whop", "s2", 0, false],
    ["WEBHOOK_503_RETRYING", "whop", "s1", 0, false],
  ])("audit row %s for %s/%s, %i ms past the cutoff: contact held = %s", async (event, provider, saleId, pastMs, held, refundId?: string) => {
    await addOrder("s1", "sale", BUYER_A, atAgeDays(WINDOW_DAYS + 40), "whop");
    await addContact("s1", "buyer-a@example.test", BUYER_A, atAgeDays(WINDOW_DAYS + 40), "whop");
    await db.query("insert into public.audit_log (at, event, details) values ($1, $2, $3)", [
      atAgeMs(WINDOW_DAYS * DAY_MS + pastMs), event, JSON.stringify({ provider, sale_id: saleId, refund_id: refundId }),
    ]);
    expect(await purge()).toBe(held ? 0 : 1);
  });

  it("keeps two buyers independent: the expired one loses contact and link, the sale itself stays", async () => {
    await addOrder("a1", "sale", BUYER_A, atAgeDays(WINDOW_DAYS + 30));
    await addContact("a1", "buyer-a@example.test", BUYER_A, atAgeDays(WINDOW_DAYS + 30));
    await addOrder("b1", "sale", BUYER_B, atAgeDays(10));
    await addContact("b1", "buyer-b@example.test", BUYER_B, atAgeDays(10));

    expect(await purge()).toBe(1);
    expect(await remainingContacts()).toEqual(["b1"]);

    const { rows } = await db.query("select sale_id, email_hash, amount_usd::float as amount, product_id from public.orders order by sale_id");
    expect(rows).toEqual([
      { sale_id: "a1", email_hash: null, amount: 39, product_id: "p1" },
      { sale_id: "b1", email_hash: BUYER_B, amount: 39, product_id: "p1" },
    ]);
  });

  it("refuses null or non-positive retention windows", async () => {
    for (const bad of [null, 0, -30]) {
      await expect(purge(bad)).rejects.toThrow(/positive/i);
    }
  });

  it("runs without locking orders or requiring READ COMMITTED isolation", async () => {
    await addOrder("old", "sale", BUYER_A, atAgeDays(WINDOW_DAYS + 30));
    await addContact("old", "buyer-a@example.test", BUYER_A, atAgeDays(WINDOW_DAYS + 30));

    await db.exec("begin isolation level repeatable read");
    try {
      expect(await purge()).toBe(1);
    } finally {
      await db.exec("commit");
    }

    const { rows } = await db.query<{ prosrc: string }>(
      `select p.prosrc
       from pg_proc p
       join pg_namespace n on n.oid = p.pronamespace
       where n.nspname = 'public' and p.proname = 'purge_expired_sale_contacts'`,
    );
    expect(rows[0].prosrc.toLowerCase()).not.toContain("lock table");
    expect(rows[0].prosrc.toLowerCase()).not.toContain("transaction_isolation");
  });

  it("indexes public.orders by (email_hash, occurred_at) for sales", async () => {
    const { rows } = await db.query<{ indexdef: string }>(
      `select indexdef
       from pg_indexes
       where schemaname = 'public' and tablename = 'orders'`,
    );
    const matches = rows.some((r) => {
      const def = r.indexdef.toLowerCase();
      return def.includes("(email_hash, occurred_at)") && def.includes("where (event_type = 'sale'::text)");
    });
    expect(matches).toBe(true);
  });

  it("is security definer with empty search_path and executable by service_role only", async () => {
    const meta = await db.query<{ prosecdef: boolean; proconfig: string[] | null }>(
      `select p.prosecdef, p.proconfig
       from pg_proc p
       join pg_namespace n on n.oid = p.pronamespace
       where n.nspname = 'public' and p.proname = 'purge_expired_sale_contacts'`,
    );
    expect(meta.rows[0].prosecdef).toBe(true);
    // Postgres formats `set search_path = ''` as `search_path=""` in pg_proc.proconfig.
    expect(meta.rows[0].proconfig).toContain('search_path=""');

    for (const role of ["anon", "authenticated"] as const) {
      await db.exec(`set role ${role}`);
      try {
        await expect(purge()).rejects.toThrow(/permission denied/i);
      } finally {
        await db.exec("reset role");
      }
    }

    await db.exec("set role service_role");
    try {
      expect(await purge()).toBe(0);
    } finally {
      await db.exec("reset role");
    }
  });
});

/** Every combination of what can hold a sale. "expired" is one second past the window, "recent" is exactly at its edge, which still counts. */
describe("the link between an expired sale and its buyer", () => {
  type Age = "none" | "expired" | "recent";
  const at = (age: Age) => atAgeMs(WINDOW_DAYS * DAY_MS + (age === "expired" ? 1000 : 0));
  const ages: Age[] = ["none", "expired", "recent"];
  const cases = (["expired", "recent"] as const).flatMap((sale) =>
    ages.flatMap((refund) => ages.flatMap((audit) => ages.flatMap((contact) => ages.map((otherSale) => ({ sale, refund, audit, contact, otherSale }))))));

  it.each(cases)("sale $sale, refund $refund, audit $audit, contact $contact, other sale $otherSale", async (c) => {
    await addOrder("s1", "sale", BUYER_A, at(c.sale));
    if (c.refund !== "none") await addOrder("s1", "refund", BUYER_A, at(c.refund));
    if (c.audit !== "none") {
      await db.query("insert into public.audit_log (at, event, details) values ($1, 'SALE_REFUNDED', $2)", [at(c.audit), JSON.stringify({ provider: "polar", sale_id: "s1" })]);
    }
    if (c.contact !== "none") await addContact("s1", "buyer-a@example.test", BUYER_A, at(c.contact));
    if (c.otherSale !== "none") await addOrder("s2", "sale", BUYER_A, at(c.otherSale));

    const held = [c.sale, c.refund, c.audit, c.otherSale].includes("recent");
    const linked = held || c.contact === "recent";
    expect(await purge()).toBe(c.contact === "expired" && !held ? 1 : 0);
    const { rows } = await db.query<{ event_type: string; email_hash: string | null }>("select event_type, email_hash from public.orders where sale_id = 's1'");
    expect(rows).toHaveLength(c.refund === "none" ? 1 : 2);
    expect(rows.map((row) => row.email_hash)).toEqual(rows.map(() => (linked ? BUYER_A : null)));
  });

  it.each([
    ["mail:click123", "mail"],
    ["mail:a:b", "mail"],
    [":click123", null],
    ["mail", "mail"],
    [null, null],
  ])("of an expired sale also loses its click id: %s becomes %s, with or without an email hash; a recent sale keeps it", async (from, to) => {
    for (const [id, hash, age] of [["s1", BUYER_A, "expired"], ["s2", null, "expired"], ["s3", BUYER_B, "recent"]] as const) await addOrder(id, "sale", hash, at(age));
    await db.query("update public.orders set attribution_id = $1", [from]);
    await purge();
    const { rows } = await db.query("select attribution_id from public.orders order by sale_id");
    expect(rows).toEqual([{ attribution_id: to }, { attribution_id: to }, { attribution_id: from }]);
  });

  it("the same sale id at another provider neither holds the link nor loses its own", async () => {
    await addOrder("s1", "sale", BUYER_A, at("expired"), "whop");
    await addOrder("s1", "sale", BUYER_B, at("recent"), "paddle");
    await addContact("s1", "buyer-b@example.test", BUYER_B, at("recent"), "paddle");
    await purge();
    const { rows } = await db.query("select provider, email_hash from public.orders order by provider");
    expect(rows).toEqual([{ provider: "paddle", email_hash: BUYER_B }, { provider: "whop", email_hash: null }]);
  });

  it("an unlinked sale can still be refunded, and that refund is unlinked once it has expired too", async () => {
    await addOrder("s1", "sale", BUYER_A, at("expired"));
    await purge();
    await addOrder("s1", "refund", BUYER_A, atAgeDays(0));
    await purge();
    const hashes = async () => (await db.query<{ email_hash: string | null }>("select email_hash from public.orders order by event_type")).rows.map((row) => row.email_hash);
    expect(await hashes()).toEqual([BUYER_A, null]);
    await purge(WINDOW_DAYS, new Date(NOW.getTime() + WINDOW_DAYS * DAY_MS + 1000));
    expect(await hashes()).toEqual([null, null]);
  });
});
