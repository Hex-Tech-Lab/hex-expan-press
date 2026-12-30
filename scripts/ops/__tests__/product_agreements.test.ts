// Contract of public.product_agreements and the two columns added to esign_envelopes (ADR 0118), on the real migration in PGlite. The
// rule about the share is tested with the other launch rules in web/src/lib/__tests__/launch-gate-sql-parity.test.ts.
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, beforeEach, afterEach, describe, expect, it } from "vitest";

const sql = (name: string) => readFileSync(new URL(`../../../supabase/migrations/${name}`, import.meta.url), "utf8");
const MIGRATION = sql("20261230120000_agreement_per_book.sql");
const PRODUCT = "11111111-1111-4111-8111-111111111111";
const SIGNER = "22222222-2222-4222-8222-222222222222";
const SHA = "a".repeat(64);
const GOOD = { product_id: PRODUCT, document_path: `legal-docs/agreements/${SHA}.pdf`, document_sha256: SHA, document_title: "Creator Publishing Agreement", creator_split_pct: "50" };

let db: PGlite;
const add = (change: Partial<Record<keyof typeof GOOD, string | null>> = {}) =>
  db.query("insert into public.product_agreements (product_id, document_path, document_sha256, document_title, creator_split_pct) values ($1, $2, $3, $4, $5)", Object.values({ ...GOOD, ...change }));
const envelope = (sha: string | null, share: string | null) =>
  db.query("insert into public.esign_envelopes (provider, envelope_id, kind, product_id, signer_id, text_version, provider_mode, document_sha256, creator_split_pct) values ('firma', 'env_1', 'C3_revenue_split', $1, $2, 'v1.4', 'test', $3, $4)", [PRODUCT, SIGNER, sha, share]);

beforeAll(async () => {
  db = new PGlite();
  await db.exec(`
    create role anon nologin; create role authenticated nologin; create role service_role nologin bypassrls;
    alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
    create schema auth; create schema private;
    create type public.consent_kind as enum ('C1_data_accuracy', 'C2_release_approval', 'C3_revenue_split');
    create table public.products (id uuid primary key);
    create table auth.users (id uuid primary key);
    create table public.creator_terms (creator_id uuid, product_id uuid, effective_from timestamptz, creator_split_pct numeric(5,2));
    create table public.consents (id uuid, creator_id uuid, product_id uuid, kind public.consent_kind, decision text, auth_provider text, external_ref text, signed_by uuid, supersedes uuid, supersedes_ids uuid[]);
    insert into public.products values ('${PRODUCT}');
    insert into auth.users values ('${SIGNER}');
    create function private.forbid_mutation() returns trigger language plpgsql set search_path = '' as $$ begin raise exception 'append-only'; end $$;
  `);
  await db.exec(sql("20261224191500_esign_envelopes.sql"));
  await db.exec(MIGRATION);
  await db.exec(MIGRATION); // safe to apply twice
});
afterAll(() => db.close());
beforeEach(() => db.exec("begin"));
afterEach(() => db.exec("rollback"));

describe("public.product_agreements", () => {
  it("keeps one agreement for each book", async () => {
    await add();
    await expect(add()).rejects.toThrow(/product_agreements_pkey/);
  });

  it.each([
    ["product_id", SIGNER, /product_id_fkey/],
    ...["agreements/a.pdf", "legal-docs/a.txt", "legal-docs/../consents/a.pdf", "legal-docs//a.pdf", "legal-docs/.pdf", "legal-docs/a b.pdf", "x/legal-docs/a.pdf"].map((path) => ["document_path", path, /document_path_check/] as const),
    ["document_sha256", "A".repeat(64), /document_sha256_check/],
    ["document_title", "  ", /document_title_check/],
    ["document_title", "x".repeat(121), /document_title_check/],
    ["creator_split_pct", "0", /creator_split_pct_check/],
    ["creator_split_pct", "100.01", /creator_split_pct_check/],
    ["creator_split_pct", null, /null value/],
  ] as Array<[keyof typeof GOOD, string | null, RegExp]>)("refuses %s = %j", async (column, value, reason) => {
    await expect(add({ [column]: value })).rejects.toThrow(reason);
  });

  it("is closed to clients; the server reads, adds and changes, and never deletes", async () => {
    const { rows } = await db.query(`select r.role,
      has_table_privilege(r.role, 'public.product_agreements', 'select') as read,
      has_table_privilege(r.role, 'public.product_agreements', 'insert') and has_table_privilege(r.role, 'public.product_agreements', 'update') as write,
      has_table_privilege(r.role, 'public.product_agreements', 'delete, truncate') as remove
      from (values ('anon'), ('authenticated'), ('service_role')) r(role) order by 1`);
    expect(rows).toEqual([
      { role: "anon", read: false, write: false, remove: false },
      { role: "authenticated", read: false, write: false, remove: false },
      { role: "service_role", read: true, write: true, remove: false },
    ]);
  });
});

describe("what was sent, on public.esign_envelopes", () => {
  it.each([[SHA, "50"], [null, null]])("takes SHA-256 %j with share %j", async (sha, share) => {
    await add();
    await expect(envelope(sha, share)).resolves.toBeDefined();
  });
  it.each([["x", "50", /document_sha256_check/], [SHA, "0", /creator_split_pct_check/], [SHA, "101", /creator_split_pct_check/]])("refuses SHA-256 %j with share %j", async (sha, share, reason) => {
    await db.exec("alter table public.esign_envelopes disable trigger esign_envelopes_recorded_agreement");
    await expect(envelope(sha, share)).rejects.toThrow(reason);
  });

  // The request is stored before it is sent, so what is refused here never reaches the creator.
  it.each([["another PDF", "b".repeat(64), "50"], ["another share", SHA, "40"], ["no share", SHA, null]])("stores no request with %s than recorded", async (_case, sha, share) => {
    await add();
    await expect(envelope(sha, share)).rejects.toThrow("this is not the agreement recorded for the book");
  });
  it("stores no request for a book without a recorded agreement, and the server's own role can store a good one", async () => {
    await db.exec("savepoint s");
    await expect(envelope(SHA, "50")).rejects.toThrow("this is not the agreement recorded for the book");
    await db.exec("rollback to savepoint s");
    await add();
    await db.exec("set local role service_role");
    await expect(envelope(SHA, "50")).resolves.toBeDefined();
  });
});
