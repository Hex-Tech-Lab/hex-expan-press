// RLS and grant contract for public.sale_contacts (buyer personal data, ADR-0067). Applies the real migration to an
// empty PGlite database: RLS must be on, and no client role (anon, authenticated) may read or write a buyer email.
// Lives under scripts/ops/__tests__ because vitest.config.ts runs that path; supabase/tests is not run by any gate.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const here = path.dirname(fileURLToPath(import.meta.url));
const MIGRATION = path.resolve(here, "../../../supabase/migrations/20261128120000_sale_contacts.sql");
const ROW = `insert into public.sale_contacts (provider, sale_id, buyer_email, email_hash) values ('p','s','a@b.co','${"0".repeat(64)}')`;

let db: PGlite;

beforeEach(async () => {
  db = new PGlite();
  await db.exec("create role anon nologin; create role authenticated nologin; create role service_role nologin;");
  await db.exec(readFileSync(MIGRATION, "utf8"));
}, 60_000); // PGlite WASM startup per test

afterEach(async () => {
  await db.close();
});

/** True when the statement is refused with a privilege error for the given client role. */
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
  it("has row level security enabled", async () => {
    const r = await db.query<{ relrowsecurity: boolean }>("select relrowsecurity from pg_class where oid = 'public.sale_contacts'::regclass");
    expect(r.rows[0].relrowsecurity).toBe(true);
  });

  it.each(["anon", "authenticated"] as const)("%s cannot select a buyer email", async (role) => {
    expect(await deniedFor(role, "select * from public.sale_contacts")).toBe(true);
  });

  it.each(["anon", "authenticated"] as const)("%s cannot insert a buyer email", async (role) => {
    expect(await deniedFor(role, ROW)).toBe(true);
  });
});
