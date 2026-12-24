// Contract of public.esign_envelopes (my own record of each e-sign envelope): applies the real migration to an empty PGlite
// database. Clients see nothing, service_role may only read and add, and a stored envelope never changes.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const here = path.dirname(fileURLToPath(import.meta.url));
const MIGRATION = path.resolve(here, "../../../supabase/migrations/20261224191500_esign_envelopes.sql");
const PRODUCT = "11111111-1111-4111-8111-111111111111";
const SIGNER = "22222222-2222-4222-8222-222222222222";
const GOOD = {
  provider: "firma",
  envelope_id: "33333333-3333-4333-8333-333333333333",
  kind: "C3_revenue_split",
  product_id: PRODUCT,
  signer_id: SIGNER,
  text_version: "v0.4",
  provider_mode: "test",
};

let db: PGlite;

const add = (change: Partial<Record<keyof typeof GOOD, string | null>> = {}) => {
  const row = { ...GOOD, ...change };
  return db.query(
    "insert into public.esign_envelopes (provider, envelope_id, kind, product_id, signer_id, text_version, provider_mode) values ($1, $2, $3, $4, $5, $6, $7)",
    [row.provider, row.envelope_id, row.kind, row.product_id, row.signer_id, row.text_version, row.provider_mode],
  );
};

beforeEach(async () => {
  db = new PGlite();
  await db.exec(`
    create role anon nologin; create role authenticated nologin; create role service_role nologin;
    alter default privileges in schema public grant all on tables to service_role;
    create schema auth; create schema private;
    create type public.consent_kind as enum ('C1_data_accuracy', 'C2_release_approval', 'C3_revenue_split');
    create table public.products (id uuid primary key);
    create table auth.users (id uuid primary key);
    insert into public.products values ('${PRODUCT}');
    insert into auth.users values ('${SIGNER}');
    create function private.forbid_mutation() returns trigger language plpgsql set search_path = '' as
      $$ begin raise exception '% is append-only', tg_table_name; end $$;
  `);
  await db.exec(readFileSync(MIGRATION, "utf8"));
});

afterEach(async () => {
  await db.close();
});

describe("public.esign_envelopes", () => {
  it("stores one envelope with its creation time", async () => {
    await add();
    const { rows } = await db.query<{ created_at: Date }>("select created_at from public.esign_envelopes");
    expect(rows).toHaveLength(1);
    expect(rows[0].created_at).toBeInstanceOf(Date);
  });

  it("can be applied twice", async () => {
    await add();
    await db.exec(readFileSync(MIGRATION, "utf8"));
    expect((await db.query("select 1 from public.esign_envelopes")).rows).toHaveLength(1);
  });

  it("refuses the same envelope twice", async () => {
    await add();
    await expect(add()).rejects.toThrow(/esign_envelopes_pkey/);
  });

  it.each([
    ["provider", " ", /provider_check/],
    ["provider", "Firma", /provider_check/],
    ["envelope_id", "", /envelope_id_check/],
    ["envelope_id", "../x", /envelope_id_check/],
    ["envelope_id", "a".repeat(129), /envelope_id_check/],
    ["kind", "C9", /invalid input value for enum/],
    ["product_id", SIGNER, /product_id_fkey/],
    ["signer_id", PRODUCT, /signer_id_fkey/],
    ["text_version", "legacy/unknown", /text_version_check/],
    ["text_version", "v", /text_version_check/],
    ["provider_mode", "sandbox", /provider_mode_check/],
    ["provider_mode", null, /null value/],
  ] as const)("refuses %s = %j", async (column, value, reason) => {
    await expect(add({ [column]: value })).rejects.toThrow(reason);
  });

  it.each([
    ["update", "update public.esign_envelopes set provider_mode = 'live'"],
    ["delete", "delete from public.esign_envelopes"],
    ["truncate", "truncate public.esign_envelopes"],
  ])("is append-only: %s is refused even for the owner", async (_name, statement) => {
    await add();
    await expect(db.exec(statement)).rejects.toThrow(/append-only/);
  });

  it("grants service_role exactly select and insert, and clients nothing", async () => {
    const { rows } = await db.query(
      "select grantee, privilege_type from information_schema.role_table_grants where table_name = 'esign_envelopes' and grantee in ('anon', 'authenticated', 'service_role') order by 2",
    );
    expect(rows).toEqual([
      { grantee: "service_role", privilege_type: "INSERT" },
      { grantee: "service_role", privilege_type: "SELECT" },
    ]);
  });

  it.each(["anon", "authenticated"])("shows %s no row, even after a grant and a permissive policy added by mistake", async (role) => {
    await add();
    await db.exec(
      `grant select on public.esign_envelopes to ${role}; create policy oops on public.esign_envelopes for select to ${role} using (true); set role ${role}`,
    );
    const { rows } = await db.query("select 1 from public.esign_envelopes");
    await db.exec("reset role");
    expect(rows).toEqual([]);
  });
});
