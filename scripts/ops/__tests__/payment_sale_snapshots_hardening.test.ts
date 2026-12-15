// Regression for 20261204000000_payment_sale_snapshots_hardening.sql (cubic P2 on PR #171). Applies the creation, hardening and
// minor-units migrations to an empty PGlite database set up like Supabase (client roles hold every grant on new public tables),
// then checks that anon and authenticated get a privilege error and service_role can still insert and read.
// No network, no .env: PGlite runs in-process. Lives under scripts/ops/__tests__ because vitest.config.ts includes no supabase/ path.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const here = path.dirname(fileURLToPath(import.meta.url));
const migration = (name: string) => readFileSync(path.resolve(here, "../../../supabase/migrations", name), "utf8");
const CREATE = "20261203153130_payment_sale_snapshots.sql";
const HARDEN = "20261204000000_payment_sale_snapshots_hardening.sql";
const MINOR_UNITS = "20261213120000_payment_sale_snapshots_minor_units.sql";

const INSERT = `insert into public.payment_sale_snapshots
  (provider, sale_id, occurred_at, time_precision, settlement_currency, subtotal_usd, tax_usd, total_usd, tax_rate_pct, snapshot)
  values ('whop', 'pay_hardening_1', now(), 'milliseconds', 'USD', 9.00, 1.26, 10.26, 14, '{}'::jsonb)`;

let db: PGlite;

beforeEach(async () => {
  db = new PGlite();
  // Supabase's roles, auth.role(), and its default privileges: a new public table grants everything to the client roles.
  await db.exec(`
    do $$ begin
      if not exists (select 1 from pg_roles where rolname = 'anon') then create role anon nologin; end if;
      if not exists (select 1 from pg_roles where rolname = 'authenticated') then create role authenticated nologin; end if;
      if not exists (select 1 from pg_roles where rolname = 'service_role') then create role service_role nologin bypassrls; end if;
    end $$;
    create schema if not exists auth;
    create or replace function auth.role() returns text language sql stable as $$ select current_user::text $$;
    grant usage on schema auth to anon, authenticated, service_role;
    grant usage on schema public to anon, authenticated, service_role;
    alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
  `);
  await db.exec(migration(CREATE));
});

afterEach(async () => {
  await db.close();
});

async function asRole<T>(role: string, run: () => Promise<T>): Promise<T> {
  await db.exec(`set role ${role}`);
  try {
    return await run();
  } finally {
    await db.exec("reset role");
  }
}

describe("payment_sale_snapshots after the hardening migration", () => {
  it("control: before hardening, the client roles hold write grants on the table", async () => {
    const r = await db.query<{ ok: boolean }>(`select has_table_privilege('anon', 'public.payment_sale_snapshots', 'INSERT') as ok`);
    expect(r.rows[0]?.ok).toBe(true);
  });

  it.each(["anon", "authenticated"] as const)("%s gets a privilege error on read and write", async (role) => {
    await db.exec(migration(HARDEN));
    await db.exec(migration(MINOR_UNITS));
    await expect(asRole(role, () => db.query("select count(*) from public.payment_sale_snapshots"))).rejects.toThrow(/permission denied/);
    await expect(asRole(role, () => db.exec(INSERT))).rejects.toThrow(/permission denied/);
  });

  it("service_role can still insert and read", async () => {
    await db.exec(migration(HARDEN));
    await db.exec(migration(MINOR_UNITS));
    await asRole("service_role", () => db.exec(INSERT));
    const r = await asRole("service_role", () =>
      db.query<{ sale_id: string }>("select sale_id from public.payment_sale_snapshots"),
    );
    expect(r.rows.map((row) => row.sale_id)).toEqual(["pay_hardening_1"]);
  });

  it("the service-role policy applies to service_role only", async () => {
    await db.exec(migration(HARDEN));
    const r = await db.query<{ roles: string }>(
      `select roles::text as roles from pg_policies where tablename = 'payment_sale_snapshots'`,
    );
    expect(r.rows.map((row) => row.roles)).toEqual(["{service_role}"]);
  });
});
