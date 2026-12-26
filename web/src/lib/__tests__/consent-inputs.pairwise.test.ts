// Runs the real submit_consent with the input check of migration 20261226130000 in-process (PGlite).
// Rows: docs/testing/pairwise/consent_inputs.model.txt. The expected results come from the rules in the migration's header.
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { isFullLegalName } from "../../../../src/domain/esign/legal_name.ts";
import { consentTextVersion } from "../../../../payments/src/settings_registry.ts";

const root = join(__dirname, "../../../..");
const migration = (name: string) => readFileSync(join(root, "supabase/migrations", name), "utf8");
const FIRST = "20261226130000_consent_inputs.sql";
const INPUTS = migration(FIRST);
// Later migrations that release a wording run too, so a new version in the settings without its migration fails here.
const LATER = readdirSync(join(root, "supabase/migrations")).filter((name) => name > FIRST && name.endsWith(".sql")).sort()
  .map(migration).filter((sql) => /insert\s+into\s+(?:public\.)?consent_wordings/i.test(sql));
const pairwise = (kind: string) => fileURLToPath(new URL(`../../../../docs/testing/pairwise/consent_inputs.${kind}`, import.meta.url));
const rowsText = readFileSync(pairwise("rows.tsv"), "utf8");
const [header, ...lines] = rowsText.trim().split("\n").map((line) => line.trim().split("\t"));
type Row = Record<"Kind" | "Decision" | "Name" | "Wording" | "Hash", string>;
const rows = lines.map((values) => Object.fromEntries(values.map((value, i) => [header[i], value])) as Row);

const SCHEMA = `
  create role anon; create role authenticated; create role service_role;
  create schema auth; create schema private;
  create table auth.users (id uuid primary key);
  create function private.forbid_mutation() returns trigger language plpgsql as $$ begin raise exception 'append-only'; end $$;
  create function auth.uid() returns uuid language sql stable as $$ select null::uuid $$;
  create function auth.role() returns text language sql stable as $$ select 'service_role'::text $$;
  create function auth.jwt() returns jsonb language sql stable as $$ select '{}'::jsonb $$;
  create function private.my_creator_ids() returns setof uuid language sql stable as $$ select '00000000-0000-4000-8000-000000000002'::uuid $$;
  create type public.consent_kind as enum ('C1_data_accuracy', 'C2_release_approval', 'C3_revenue_split');
  create table public.products (id uuid primary key, creator_id uuid, release_sha256 text);
  create table public.creator_users (creator_id uuid not null, user_id uuid not null);
  create table public.audit_log (id bigint generated always as identity primary key, at timestamptz not null default now(), actor uuid, creator_id uuid, event text not null, details jsonb not null default '{}');
  create table public.consents (
    id uuid primary key default gen_random_uuid(), kind public.consent_kind not null, product_id uuid not null, creator_id uuid not null,
    decision text not null check (decision in ('given', 'refused')), text_version text not null,
    document_sha256 text not null check (document_sha256 ~ '^[0-9a-f]{64}$'), typed_name text not null check (length(trim(typed_name)) >= 2),
    signed_by uuid not null, auth_provider text not null, ip inet, user_agent text, external_ref text, evidence_path text,
    supersedes uuid references public.consents(id), signed_at timestamptz not null default now()
  );
`;
const u = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const FILE = "c".repeat(64);
const ZERO = "0".repeat(64);
const KIND: Record<string, string> = { C1: "C1_data_accuracy", C2: "C2_release_approval", C3: "C3_revenue_split" };
const NAME: Record<string, string> = { full: "Jane Example", arabic: "خالد أحمد", nbsp: "Jane\u00a0Example", one_word: "Jane", short_word: "Jane E", digits: "Jane 123" };
const WORDING: Record<string, string> = { released: consentTextVersion(), unknown: "v9.9", blank: "" };

let db: PGlite;
const sign = (kind: string, decision: string, version: string, sha: string, name: string) =>
  db.query("select public.submit_consent($1::uuid, $2, $3, $4, $5, $6, null::inet, 'ua', 'email', null, null, $7::uuid)", [u(1), kind, decision, version, sha, name, u(3)]);
const plausible = async (name: string) =>
  (await db.query<{ ok: boolean }>("select coalesce(private.is_plausible_full_name($1), false) as ok", [name])).rows[0].ok;

beforeAll(async () => {
  db = new PGlite();
  await db.exec(SCHEMA);
  // The newest submit_consent (20261225040000) and what it needs.
  for (const name of ["20261116142329_consents_supersedes_set.sql", "20261224191500_esign_envelopes.sql", "20261225040000_agreement_order.sql"]) await db.exec(migration(name));
  await db.exec(INPUTS);
  await db.exec(INPUTS); // safe to apply twice
  for (const sql of LATER) await db.exec(sql);
  await db.query("insert into public.products values ($1, $2, $3)", [u(1), u(2), FILE]);
  await db.query("insert into public.creator_users values ($1, $2)", [u(2), u(3)]);
});
afterAll(() => db.close());
beforeEach(() => db.exec("begin"));
afterEach(() => db.exec("rollback"));

/** What the rules ask, first broken rule first. null: the consent is recorded. */
function refusal(r: Row): RegExp | null {
  if (r.Kind === "C3" || r.Decision === "refused") return null;
  if (r.Kind === "C2" && r.Hash === "zero") return /requires the release PDF sha256/; // submit_consent itself
  if (["one_word", "short_word", "digits"].includes(r.Name)) return /full legal name/;
  if (r.Wording !== "released") return /wording version is not released/;
  if (r.Kind === "C1" && r.Hash === "file") return /has no document/;
  return null;
}

describe("the database check on a creator's consent", () => {
  it("the rows are what PICT makes from the model", () => {
    expect(execFileSync("/usr/local/bin/pict", [pairwise("model.txt")], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] })).toBe(rowsText);
  });

  it.each(rows)("$Kind $Decision, name $Name, wording $Wording, hash $Hash", async (r) => {
    const written = sign(KIND[r.Kind], r.Decision, WORDING[r.Wording], r.Hash === "zero" ? ZERO : FILE, NAME[r.Name]);
    const why = refusal(r);
    if (why) return expect(written).rejects.toThrow(why);
    await written;
    expect((await db.query("select 1 from public.consents")).rows).toHaveLength(1);
  });

  // The pairs above seldom break exactly one rule, so each rule also gets a consent that breaks only that one.
  it.each([
    ["C1", ZERO, "Jane", "released", /full legal name/], ["C1", ZERO, "Jane Example", "unknown", /not released/], ["C1", FILE, "Jane Example", "released", /has no document/],
    ["C2", FILE, "ab", "released", /full legal name/], ["C2", FILE, "Jane Example", "blank", /not released/],
  ])("%s with one fault is refused (%#)", async (kind, sha, name, wording, why) => {
    await expect(sign(KIND[kind], "given", WORDING[wording], sha, name)).rejects.toThrow(why);
  });

  it.each([["C1", ZERO], ["C2", FILE]])("%s as the page sends it is recorded", async (kind, sha) => {
    await sign(KIND[kind], "given", consentTextVersion(), sha, "Jane Example");
    expect((await db.query("select 1 from public.consents")).rows).toHaveLength(1);
  });

  // The same names as legal_name.test.ts, and one for each kind of space JavaScript knows.
  const names = ["Jane Example", "  Jane   van Example ", "Zoë D’Arcy-Müller", "خالد أحمد", "Jo Li", "Zoe\u0308 Example", "خالد\u064e أحمد", "Anne-Marie O'Neil", "李小龙 王明"]
    .concat([..."\t\n\v\f\r\u00a0\u1680\u2000\u200a\u2028\u2029\u202f\u205f\u3000\ufeff"].map((space) => `Jane${space}Example`));
  it.each(names)("takes every name the page takes: %j", async (name) => {
    expect(isFullLegalName(name)).toBe(true);
    expect(await plausible(name)).toBe(true);
  });

  it.each(["", " ", "ab", "Jane", "Jane E", "Jane E.", "Jane 123", "jane@example.com Example", "Jane <b>", "-- --", "'' ''", "-a -b", "Jane ’’", "\u0001\u0002 \u0003\u0004", "\u001b\u001b \u007f\u007f", "\u200b\u200b \u200b\u200b", "\u009b\u009b \u009b\u009b", "\u202e\u202e \u202e\u202e", "Jane\u0085Example", "Jane Exam\u200dple", "\u2800\u2800 \u2800\u2800", "\u3164\u3164 \u3164\u3164", "\ufe0f\ufe0f \ufe0f\ufe0f", "١٢ ٣٤", "😀😀 😀😀"])("refuses %j", async (name) => {
    expect(await plausible(name)).toBe(false);
  });

  const characters = (kind: RegExp) => {
    const found: string[] = [];
    for (let code = 1; code <= 0x10ffff; code++) {
      if (code >= 0xd800 && code <= 0xdfff) continue; // halves of a pair, not characters
      const character = String.fromCodePoint(code);
      if (kind.test(character)) found.push(character);
    }
    return found;
  };
  const passing = async (list: string[]) =>
    (await db.query<{ n: string }>("select n from unnest($1::text[]) n where private.is_plausible_full_name(n) is not false", [list])).rows.map((row) => row.n);

  it("refuses a control or invisible character anywhere in a name, as the page does", async () => {
    const list = characters(/[\p{Cc}\p{Cf}\u115f\u1160\u3164\uffa0]/u).filter((character) => !/\s/.test(character)).map((character) => `Jane Exam${character}ple`);
    expect(list.length).toBeGreaterThan(200);
    expect(list.filter(isFullLegalName)).toEqual([]);
    expect(await passing(list)).toEqual([]);
  });

  it("refuses a name made only of characters that show nothing, or that PostgreSQL does not count as letters", async () => {
    const list = characters(/[\p{Default_Ignorable_Code_Point}\p{M}\p{P}\p{S}\p{N}]/u);
    expect(list.length).toBeGreaterThan(10_000);
    const passed = await passing(list.map((character) => `${character}${character} ${character}${character}`));
    // Roman numerals, letters in a circle and vowel marks count as letters for PostgreSQL. The page refuses a name made of them.
    expect(passed.filter(isFullLegalName)).toEqual([]);
    expect(passed.filter((name) => !/^\p{Alphabetic}/u.test(name) || /\p{Default_Ignorable_Code_Point}/u.test(name))).toEqual([]);
  }, 30_000);

  it("takes every letter and accent the page takes and the server knows", async () => {
    const list = characters(/[\p{L}\p{M}]/u);
    const { rows: unknown } = await db.query<{ c: string }>("select c from unnest($1::text[]) c where not unicode_assigned(c)", [list]);
    const newer = new Set(unknown.map((row) => row.c));
    const words = list.filter((character) => !newer.has(character)).map((character) => (/\p{L}/u.test(character) ? `${character}a` : `a${character}b`))
      .filter((word) => isFullLegalName(`${word} ${word}`));
    expect(words.length).toBeGreaterThan(130_000);
    // Many words in one name: it passes only when each word does.
    const names: string[] = [];
    for (let i = 0; i < words.length; i += 500) names.push(`Jane ${words.slice(i, i + 500).join(" ")}`);
    expect(await passing(names)).toHaveLength(names.length);
  }, 30_000);

  it("a signed-in creator who calls the function directly meets the same check", async () => {
    await db.exec("create or replace function auth.role() returns text language sql stable as $$ select 'authenticated'::text $$");
    await db.exec(`create or replace function auth.uid() returns uuid language sql stable as $$ select '${u(3)}'::uuid $$`);
    await db.exec("grant usage on schema auth to authenticated; set local role authenticated");
    await db.exec("savepoint before_signing");
    await expect(sign(KIND.C1, "given", consentTextVersion(), ZERO, "\u200b\u200b \u200b\u200b")).rejects.toThrow(/full legal name/);
    await db.exec("rollback to before_signing");
    await expect(db.query("select 1 from public.consent_wordings")).rejects.toThrow(/permission denied/);
    await db.exec("rollback to before_signing");
    await sign(KIND.C1, "given", consentTextVersion(), ZERO, "Jane Example");
    await db.exec("reset role");
    expect((await db.query("select 1 from public.consents")).rows).toHaveLength(1);
  });

  it("the wording version in the settings is a released one", async () => {
    const { rows: listed } = await db.query<{ version: string }>("select version from public.consent_wordings");
    expect(listed.map((row) => row.version)).toContain(consentTextVersion());
  });

  it.each(["update public.consent_wordings set version = 'v8.0'", "delete from public.consent_wordings", "truncate public.consent_wordings"])(
    "the list of wordings can only be added to: %s", async (sql) => {
      await expect(db.exec(sql)).rejects.toThrow("append-only");
    },
  );
});
