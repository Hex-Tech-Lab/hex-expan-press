// Runs the real submit_consent and submit_review_answer with migration 20270102090000 in-process (PGlite).
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ANSWER_MAX_CHARS } from "../review-answer-limit";

const migration = (name: string) => readFileSync(new URL(`../../../../supabase/migrations/${name}.sql`, import.meta.url), "utf8");
const RULES = migration("20270102090000_evidence_and_answer_inputs");
const SCHEMA = `
  create role anon; create role authenticated; create role service_role;
  create schema auth; create schema private;
  create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('test.uid', true), '')::uuid $$;
  create function auth.role() returns text language sql stable as $$ select nullif(current_setting('test.role', true), '') $$;
  create function auth.jwt() returns jsonb language sql stable as $$ select '{}'::jsonb $$;
  create table public.creator_users (creator_id uuid not null, user_id uuid not null);
  create function private.my_creator_ids() returns setof uuid language sql stable security definer as $$ select creator_id from public.creator_users where user_id = auth.uid() $$;
  create type public.consent_kind as enum ('C1_data_accuracy', 'C2_release_approval', 'C3_revenue_split');
  create table public.products (id uuid primary key, creator_id uuid, release_sha256 text);
  create table public.audit_log (id bigint generated always as identity primary key, at timestamptz not null default now(), actor uuid, creator_id uuid, event text not null, details jsonb not null default '{}');
  create table public.review_items (id uuid primary key, product_id uuid not null, code text not null, options jsonb not null default '[]');
  create table public.review_answers (id uuid primary key default gen_random_uuid(), item_id uuid not null, choice text, free_text text, answered_by uuid not null, answered_at timestamptz not null default now());
  create table public.esign_envelopes (provider text, envelope_id text, kind public.consent_kind, product_id uuid, signer_id uuid, provider_mode text, created_at timestamptz);
  create table public.consents (
    id uuid primary key default gen_random_uuid(), kind public.consent_kind not null, product_id uuid not null, creator_id uuid not null,
    decision text not null, text_version text not null, document_sha256 text not null, typed_name text not null, signed_by uuid not null,
    auth_provider text not null, ip inet, user_agent text, external_ref text, evidence_path text, supersedes uuid, supersedes_ids uuid[], signed_at timestamptz not null default now()
  );
`;
const u = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const [BOOK, CREATOR, PERSON, WITH_OPTIONS, WITHOUT_OPTIONS] = [1, 2, 3, 11, 12].map(u);

let db: PGlite;
const as = (role: string | null, user: string | null) => db.query("select set_config('test.role', $1, false), set_config('test.uid', $2, false)", [role ?? "", user ?? ""]);
const consent = (signer: string | null) =>
  db.query("select public.submit_consent($1::uuid, 'C1_data_accuracy', 'given', 'v1.4', $2, 'Jane Example', '203.0.113.9'::inet, 'made up', 'email', null, null, $3::uuid)", [BOOK, "0".repeat(64), signer]);
const answer = (item: string, choice: string | null, text: string | null) => db.query("select public.submit_review_answer($1::uuid, $2, $3)", [item, choice, text]);
const origins = async () => (await db.query<{ ip: string | null; user_agent: string | null; signed_by: string }>("select host(ip) as ip, user_agent, signed_by from public.consents")).rows;

beforeAll(async () => {
  db = new PGlite();
  await db.exec(SCHEMA);
  for (const name of ["20260927000000_submit_review_answer_rpc", "20261225040000_agreement_order"]) await db.exec(migration(name));
  await db.exec(RULES);
  await db.exec(RULES); // safe to apply twice
  await db.query("insert into public.products (id, creator_id) values ($1, $2)", [BOOK, CREATOR]);
  await db.query("insert into public.creator_users values ($1, $2)", [CREATOR, PERSON]);
  await db.query(`insert into public.review_items (id, product_id, code, options) values ($1, $3, 'A1', '[{"key":"a","label":"Yes"},{"key":"b","label":"No"}]'), ($2, $3, 'A2', '[]')`, [WITH_OPTIONS, WITHOUT_OPTIONS, BOOK]);
}, 60_000);
afterAll(() => db.close());
beforeEach(() => db.exec("begin"));
afterEach(() => db.exec("rollback"));

describe("address and browser of a consent", () => {
  it("are kept when the server records the consent for the person", async () => {
    await as("service_role", null);
    await consent(PERSON);
    expect(await origins()).toEqual([{ ip: "203.0.113.9", user_agent: "made up", signed_by: PERSON }]);
  });

  it("stay empty when the creator calls the function directly", async () => {
    await as("authenticated", PERSON);
    await consent(null);
    expect(await origins()).toEqual([{ ip: null, user_agent: null, signed_by: PERSON }]);
  });
});

describe("an answer", () => {
  beforeEach(() => as("authenticated", PERSON));

  it.each<[string, string, string | null, string | null]>([
    ["an offered choice", WITH_OPTIONS, "b", null],
    ["an offered choice and a text", WITH_OPTIONS, "a", "In 1962."],
    ["a text to a question without choices", WITHOUT_OPTIONS, null, "In 1962."],
    ["the longest text", WITHOUT_OPTIONS, null, "x".repeat(ANSWER_MAX_CHARS)],
  ])("is taken: %s", async (_name, item, choice, text) => {
    await answer(item, choice, text);
    expect((await db.query("select choice, free_text from public.review_answers")).rows).toEqual([{ choice, free_text: text }]);
  });

  it.each<[string, string, string | null, string | null, string]>([
    ["a choice that is not offered", WITH_OPTIONS, "c", null, "the choice is not one of this question"],
    ["a choice where none is offered", WITHOUT_OPTIONS, "a", null, "the choice is not one of this question"],
    ["a text that is too long", WITHOUT_OPTIONS, null, "x".repeat(ANSWER_MAX_CHARS + 1), "the answer is too long"],
  ])("is refused: %s", async (_name, item, choice, text, message) => {
    await expect(answer(item, choice, text)).rejects.toMatchObject({ message, code: "23514" });
  });
});
