// Client-role grants on public.product_authority, replayed from the real revoke migrations (PGlite, in process).
// The anon and authenticated roles (the public API key) must hold no privilege on the table or view. The owner keeps
// its privileges, which is the negative control: a passing run proves the revoke took effect, not that the check is blind.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { beforeAll, describe, expect, it } from "vitest";

const rootDir = join(__dirname, "../..");
const migration = (name: string) => readFileSync(join(rootDir, "supabase/migrations", name), "utf8");

const REVOKE_MIGRATIONS = [
  "20261203214940_product_authority_revoke_select.sql",
  "20261203221139_product_authority_revoke_maintain.sql",
  "20261204010000_product_authority_revoke_client_writes.sql",
].map(migration);

// Stand-in for the production object. The migrations act on grants, not on the view's definition.
const BASE_SCHEMA = `
  create role anon;
  create role authenticated;
  create role product_owner nologin;
  create table public.product_authority_source (product_id text primary key);
  create view public.product_authority as select product_id from public.product_authority_source;
  alter view public.product_authority owner to product_owner;
  grant select, insert, update, delete, truncate, references, trigger, maintain on public.product_authority to anon, authenticated;
`;

// Privileges the public API roles must not hold once the revoke migrations are applied.
const CLIENT_PRIVILEGES = ["SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE", "REFERENCES", "TRIGGER", "MAINTAIN"] as const;

async function privilegeMap(db: PGlite, role: string): Promise<Record<string, boolean>> {
  const out: Record<string, boolean> = {};
  for (const p of CLIENT_PRIVILEGES) {
    const r = await db.query<{ ok: boolean }>(
      `select has_table_privilege($1, 'public.product_authority', $2) as ok`,
      [role, p],
    );
    out[p] = r.rows[0].ok;
  }
  return out;
}

describe("product_authority: client-role grants are revoked by the migrations", () => {
  let db: PGlite;

  beforeAll(async () => {
    db = new PGlite();
    await db.exec(BASE_SCHEMA);
  }, 60_000);

  it("before the revoke migrations, anon and authenticated hold the write and read grants (control)", async () => {
    for (const role of ["anon", "authenticated"]) {
      const before = await privilegeMap(db, role);
      expect(before.SELECT).toBe(true);
      expect(before.INSERT).toBe(true);
      expect(before.DELETE).toBe(true);
    }
  });

  it("after replaying the three revoke migrations, anon and authenticated hold no privilege on the table or view", async () => {
    for (const sql of REVOKE_MIGRATIONS) {
      await db.exec(sql);
    }
    for (const role of ["anon", "authenticated"]) {
      const after = await privilegeMap(db, role);
      for (const p of CLIENT_PRIVILEGES) {
        expect(after[p], `${role} ${p}`).toBe(false);
      }
    }
  });

  it("the owner keeps its privileges after the revoke (negative control, non-superuser owner)", async () => {
    // The session runs as postgres, a superuser, for which has_table_privilege is always true, so a check on it
    // cannot fail. The view is owned by product_owner (not a superuser), so this control is falsifiable.
    const owner = await privilegeMap(db, "product_owner");
    expect(owner.INSERT).toBe(true);
    expect(owner.SELECT).toBe(true);
  });

  it("replaying the revoke migrations a second time is harmless (idempotent)", async () => {
    for (const sql of REVOKE_MIGRATIONS) {
      await expect(db.exec(sql)).resolves.not.toThrow();
    }
  });
});
