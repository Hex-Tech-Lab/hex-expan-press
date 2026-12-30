// The address rule of the launch gate, run against the real migrations in an in-process Postgres (PGlite).
// Rows: docs/testing/pairwise/launch_release_path.model.txt; rule: ADR 0063 amendment 2.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { releaseKeyFingerprint } from "../../../../payments/src/release_key";
import { addAgreement, CREATOR_TERMS_TABLE_SQL, insertCreatorTerms, TERM_BY_OWNER } from "./support/creator_terms";
import { launchGateMigrations } from "./support/launch_gate_migrations";

const file = (path: string) => fileURLToPath(new URL(`../../../../${path}`, import.meta.url));
const pairwise = (kind: string) => file(`docs/testing/pairwise/launch_release_path.${kind}`);
const rowsText = readFileSync(pairwise("rows.tsv"), "utf8");
const rows = rowsText.trim().split("\n").slice(1).map((line) => line.trim().split("\t") as [string, string, string]);

const OWN = "20261226140000_launch_gate_release_path.sql";
// The address rule is applied twice in its own place: it is safe to run again, and a later gate migration still comes last.
const MIGRATIONS = launchGateMigrations().flatMap(({ name, sql }) => (name === OWN ? [sql, sql] : [sql]));

const SCHEMA = `
  create role anon; create role authenticated; create role service_role bypassrls;
  create type public.consent_kind as enum ('C1_data_accuracy', 'C2_release_approval', 'C3_revenue_split');
  create table public.creators (id uuid primary key, handle text not null unique, display_name text not null);
  create table public.products (
    id uuid primary key, creator_id uuid, release_sha256 text check (release_sha256 ~ '^[0-9a-f]{64}$'), release_path text,
    checkout_mode text check (checkout_mode in ('gated','live','sandbox','paddle'))
  );
  create table public.consents (
    id uuid primary key default gen_random_uuid(), kind public.consent_kind not null, product_id uuid, creator_id uuid,
    decision text not null, document_sha256 text, supersedes uuid, external_ref text, signed_by uuid,
    auth_provider text not null default 'firma'
  );
  create schema auth; create schema private;
  create table auth.users (id uuid primary key);
  create function private.forbid_mutation() returns trigger language plpgsql set search_path = '' as
    $$ begin raise exception '% is append-only', tg_table_name; end $$;
  ${CREATOR_TERMS_TABLE_SQL}
`;
const u = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const BOOK = u(1);
const SIGNER = u(4);
const OWNER: Record<string, string> = { creator: u(2), house: u(3) };
const SHA = "c".repeat(64);
const NEXT = "d".repeat(64);
const goodPath = (sha: string) => `release/${sha}/Book.pdf`;
/** The address in the row, against the hash the row ends with. */
const address = (kind: string, sha: string): string | null => ({
  holds: goodPath(sha).replace("Book", "Book_2"),
  holds_other: goodPath("e".repeat(64)),
  plain: "release/book.pdf",
  hash_in_name: `release/${sha}.pdf`,
  folder_only: `release/${sha}/`,
  dot_part: `release/${sha}/..`,
  slash_first: `/release/${sha}/Book.pdf`,
  double_slash: `release//${sha}/Book.pdf`,
  blank_name: `release/${sha}/ `,
  other_character: `release/${sha}/Book%2e.pdf`,
  null: null,
})[kind] ?? null;

let db: PGlite;
const audits = async () => (await db.query<{ n: number }>("select count(*)::int as n from public.audit_launch_events")).rows[0].n;
const insert = (owner: string, mode: string, sha: string, path: string | null) =>
  db.query("insert into public.products (id, creator_id, release_sha256, release_path, checkout_mode) values ($1, $2, $3, $4, $5)", [BOOK, OWNER[owner], sha, path, mode]);
/** Everything the gate asks for, for this hash, so that only the address can stop the write. */
async function approve(owner: string, sha: string) {
  if (owner === "house") {
    await db.query("delete from public.house_release_pins");
    await db.query("insert into public.house_release_pins (product_id, sha256) values ($1, $2)", [BOOK, sha]);
    return;
  }
  await db.query("delete from public.consents");
  for (const kind of ["C1_data_accuracy", "C2_release_approval", "C3_revenue_split"]) {
    await db.query("insert into public.consents (kind, product_id, creator_id, decision, document_sha256, external_ref, signed_by) values ($1, $2, $3, 'given', $4, $5, $6)", [kind, BOOK, OWNER.creator, sha, "env_1", SIGNER]);
  }
  await addAgreement(db, BOOK, "d".repeat(64));
  await db.query(
    "insert into public.esign_envelopes (provider, envelope_id, kind, product_id, signer_id, text_version, provider_mode, creator_split_pct, document_sha256) values ('firma', 'env_1', 'C3_revenue_split', $1, $2, 'v1.1', 'live', $3, repeat('d', 64)) on conflict do nothing",
    [BOOK, SIGNER, TERM_BY_OWNER.creator],
  );
}

beforeAll(async () => {
  db = new PGlite();
  await db.exec(SCHEMA);
  for (const sql of MIGRATIONS) await db.exec(sql);
  await db.query("insert into public.creators (id, handle, display_name, is_house) values ($1, 'creator', 'Creator', false), ($2, 'house', 'House', true)", [OWNER.creator, OWNER.house]);
  await db.query("insert into auth.users values ($1)", [SIGNER]);
});
afterAll(() => db.close());
beforeEach(() => db.exec("begin"));
afterEach(() => db.exec("rollback"));

async function write(kind: string, path: string, owner: string) {
  const sha = kind === "hash_on_live" ? NEXT : SHA;
  const to = address(path, sha);
  if (kind === "insert_live") {
    // The gate reads the terms and the pin of a book that is not there yet, so the keys on products wait for the end.
    await db.exec("set session_replication_role = replica");
    await approve(owner, sha);
    await insertCreatorTerms(db, { creatorId: OWNER[owner], productId: BOOK, value: TERM_BY_OWNER[owner as "creator" | "house"] });
    await db.exec("set session_replication_role = origin");
    return { to, sha, run: () => insert(owner, "live", sha, to) };
  }
  await insert(owner, "gated", SHA, kind === "go_live" ? to : goodPath(SHA));
  await insertCreatorTerms(db, { creatorId: OWNER[owner], productId: BOOK, value: TERM_BY_OWNER[owner as "creator" | "house"] });
  await approve(owner, SHA);
  if (kind === "go_live") return { to, sha, run: () => db.query("update public.products set checkout_mode = 'live'") };
  if (kind !== "path_on_gated") await db.query("update public.products set checkout_mode = 'live'");
  await approve(owner, sha);
  if (kind === "hash_on_live") return { to, sha, run: () => db.query("update public.products set release_sha256 = $1, release_path = $2", [sha, to]) };
  return { to, sha, run: () => db.query("update public.products set release_path = $1", [to]) };
}

describe("the address of a release file on sale holds its approved SHA-256", () => {
  it.each(rows)("%s, address %s, owner %s", async (kind, path, owner) => {
    const { to, sha, run } = await write(kind, path, owner);
    const before = await audits();
    if (kind === "path_on_gated") {
      await run();
      expect(await audits()).toBe(before);
      return;
    }
    // The database and the code read an address the same way.
    expect(to !== null && releaseKeyFingerprint(to) === sha).toBe(path === "holds");
    if (path === "holds" && kind === "insert_live") {
      // The address is right, but no new row can be live: its audit row needs the book first.
      await expect(run()).rejects.toThrow(/audit_launch_events_product_id_fkey/);
    } else if (path === "holds") {
      await run();
      expect(await audits()).toBe(before + 1);
    } else {
      await expect(run()).rejects.toThrow(/the address of the release file does not hold its approved SHA-256/);
    }
  });

  it("refuses a new hash on a live book that keeps its old address", async () => {
    const { run } = await write("path_on_live", "holds", "creator");
    await run();
    await approve("creator", NEXT);
    await expect(db.query("update public.products set release_sha256 = $1", [NEXT])).rejects.toThrow(/does not hold its approved SHA-256/);
  });

  it("applies the address rule twice", () => {
    expect(MIGRATIONS).toHaveLength(launchGateMigrations().length + 1);
  });

  it("has the rows PICT makes from the model", () => {
    expect(execFileSync("/usr/local/bin/pict", [pairwise("model.txt")], { encoding: "utf8" })).toBe(rowsText);
  });
});
