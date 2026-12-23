// RLS and grant contract for public.sale_contacts (buyer personal data, ADR-0067). Applies the real migration to an
// empty PGlite database: RLS must be on, the only policy denies, and no client role may read or write a buyer email.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const here = path.dirname(fileURLToPath(import.meta.url));
const MIGRATION = path.resolve(here, "../../../supabase/migrations/20261223210000_sale_contacts.sql");
const ROW = `insert into public.sale_contacts (provider, sale_id, buyer_email, email_hash) values ('p','s','a@b.co','${"0".repeat(64)}')`;

let db: PGlite;

beforeEach(async () => {
  db = new PGlite();
  await db.exec("create role anon nologin; create role authenticated nologin; create role service_role nologin; alter default privileges in schema public grant all on tables to service_role;");
  // The migration also indexes orders, so the columns it names must exist.
  await db.exec("create table public.orders (email_hash text, event_type text, occurred_at timestamptz);");
  await db.exec(readFileSync(MIGRATION, "utf8"));
});

afterEach(async () => {
  await db.close();
});

async function deniedFor(role: "anon" | "authenticated", stmt: string): Promise<boolean> {
  await db.exec(`set role ${role}`);
  try {
    await db.query(stmt);
    return false;
  } catch (e) {
    return /permission denied/i.test(String((e as Error).message ?? e));
  } finally {
    await db.exec("reset role");
  }
}

describe("public.sale_contacts RLS and grants (ADR-0067)", () => {
  it("has row level security enabled and one restrictive policy that denies", async () => {
    const r = await db.query<{ relrowsecurity: boolean }>("select relrowsecurity from pg_class where oid = 'public.sale_contacts'::regclass");
    expect(r.rows[0].relrowsecurity).toBe(true);
    const p = await db.query("select policyname, permissive, qual, with_check from pg_policies where schemaname = 'public' and tablename = 'sale_contacts'");
    expect(p.rows).toEqual([{ policyname: "deny_client_sale_contacts", permissive: "RESTRICTIVE", qual: "false", with_check: "false" }]);
  });

  it.each(["anon", "authenticated"] as const)("a grant and a permissive policy added by mistake still show %s no row", async (role) => {
    await db.exec(`${ROW}; grant select on public.sale_contacts to ${role}; create policy oops on public.sale_contacts for select to ${role} using (true);`);
    await db.exec(`set role ${role}`);
    const seen = await db.query("select 1 from public.sale_contacts");
    await db.exec("reset role");
    expect(seen.rows).toEqual([]);
  });

  it("refuses a blank provider", async () => {
    await expect(db.query(ROW.replace("'p'", "' '"))).rejects.toThrow(/sale_contacts_provider_check/);
  });

  it.each(["anon", "authenticated"] as const)("%s cannot select a buyer email", async (role) => {
    expect(await deniedFor(role, "select * from public.sale_contacts")).toBe(true);
  });

  it("grants service_role exactly select, insert and delete", async () => {
    const r = await db.query<{ privilege_type: string }>(
      "select privilege_type from information_schema.role_table_grants where table_schema = 'public' and table_name = 'sale_contacts' and grantee = 'service_role' order by 1",
    );
    expect(r.rows.map((x) => x.privilege_type)).toEqual(["DELETE", "INSERT", "SELECT"]);
  });

  it.each(["anon", "authenticated"] as const)("%s cannot insert a buyer email", async (role) => {
    expect(await deniedFor(role, ROW)).toBe(true);
  });
});
