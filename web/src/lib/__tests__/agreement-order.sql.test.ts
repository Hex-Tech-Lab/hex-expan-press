// Runs the real submit_consent (migration 20261225040000) in-process (PGlite), with the envelope and launch gate migrations it meets.
// Proves ADR 0115 amendment 2: the agreement made last is in force, in whatever order the agreements are recorded, for every reader.
// Amendment 4: a live agreement is in force before a test one, whichever was made or recorded last.
// The advisory lock is not exercised here: PGlite has one connection.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { addAgreement, CREATOR_TERMS_TABLE_SQL } from "./support/creator_terms";
import { strictChainHead, type ConsentChainRow } from "../consent-chain";

const migration = (name: string) => readFileSync(join(__dirname, "../../../../supabase/migrations", name), "utf8");
const ORDER = migration("20261225040000_agreement_order.sql");

const SCHEMA = `
  create role anon; create role authenticated; create role service_role;
  create schema auth; create schema private;
  create table auth.users (id uuid primary key);
  create function private.forbid_mutation() returns trigger language plpgsql as $$ begin raise exception 'append-only'; end $$;
  create function auth.uid() returns uuid language sql stable as $$ select null::uuid $$;
  create function auth.role() returns text language sql stable as $$ select 'service_role'::text $$;
  create function auth.jwt() returns jsonb language sql stable as $$ select '{}'::jsonb $$;
  create type public.consent_kind as enum ('C1_data_accuracy', 'C2_release_approval', 'C3_revenue_split');
  create table public.products (id uuid primary key, creator_id uuid, release_sha256 text);
  create table public.creator_users (creator_id uuid not null, user_id uuid not null);
  create table public.audit_log (
    id bigint generated always as identity primary key,
    at timestamptz not null default now(),
    actor uuid, creator_id uuid, event text not null,
    details jsonb not null default '{}'
  );
  create table public.consents (
    id uuid primary key default gen_random_uuid(),
    kind public.consent_kind not null,
    product_id uuid not null,
    creator_id uuid not null,
    decision text not null check (decision in ('given', 'refused')),
    text_version text not null,
    document_sha256 text not null check (document_sha256 ~ '^[0-9a-f]{64}$'),
    typed_name text not null check (length(trim(typed_name)) >= 2),
    signed_by uuid not null,
    auth_provider text not null,
    ip inet,
    user_agent text,
    external_ref text,
    evidence_path text,
    supersedes uuid references public.consents(id),
    signed_at timestamptz not null default now()
  );
`;

// Only the agreement rule of the launch gate: the rest of that file needs tables this test does not use.
const GATE = migration("20261224210000_live_agreement_gate.sql").split("create or replace function public.launch_block_reason")[0];
// Adds the share (ADR 0118). No creator_terms row is written here, so there is nothing to compare it with.
const SHARE = migration("20261230120000_agreement_per_book.sql");

const u = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const CREATOR = u(900);
const USER = u(800);
const P = u(100);
const C3 = "C3_revenue_split";

let db: PGlite;

const day = (n: number) => `2026-12-0${n}T00:00:00.000Z`;

async function envelope(id: string, madeOn: number, change: { mode?: string; signer?: string; provider?: string } = {}) {
  await db.query(
    "insert into public.esign_envelopes (provider, envelope_id, kind, product_id, signer_id, text_version, provider_mode, created_at, creator_split_pct, document_sha256) values ($1, $2, $3, $4, $5, 'v0.4', $6, $7, 50, repeat('d', 64))",
    [change.provider ?? "firma", id, C3, P, change.signer ?? USER, change.mode ?? "live", day(madeOn)],
  );
}

async function record(ref: string | null, decision = "given", kind = C3): Promise<string> {
  const { rows } = await db.query<{ id: string }>(
    "select public.submit_consent($1::uuid, $2, $3, 'v0.4', $4, 'Jane Doe', null::inet, 'ua', 'firma', $5, null, $6::uuid) as id",
    [P, kind, decision, "c".repeat(64), ref, USER],
  );
  return rows[0].id;
}

/** The consent in force, asked of the TypeScript reader and of the database rule. Both must agree. */
async function inForce(): Promise<string | null> {
  const { rows } = await db.query<ConsentChainRow & { external_ref: string | null }>(
    "select id::text, kind::text, decision, product_id::text, supersedes::text, supersedes_ids::text[], external_ref from public.consents",
  );
  const head = strictChainHead(rows, P, C3);
  const kinds = await db.query<{ k: string }>("select public.strict_active_consent_kinds($1, $2) as k", [CREATOR, P]);
  expect(kinds.rows.some((r) => r.k === C3)).toBe(head?.decision === "given");
  return head && head.decision === "given" ? head.external_ref : null;
}

const state = async () => (await db.query<{ s: string }>("select public.revenue_agreement_state($1, $2) as s", [CREATOR, P])).rows[0].s;

beforeAll(async () => {
  db = new PGlite();
  await db.exec(SCHEMA);
  await db.exec(migration("20261116142329_consents_supersedes_set.sql"));
  await db.exec(migration("20261224191500_esign_envelopes.sql"));
  await db.exec(GATE);
  await db.exec(ORDER);
  await db.exec("create table public.creators (id uuid primary key)");
  await db.exec(CREATOR_TERMS_TABLE_SQL);
  await db.exec(SHARE);
  await db.query("insert into auth.users values ($1), ($2)", [USER, u(801)]);
  await db.query("insert into public.products (id, creator_id, release_sha256) values ($1, $2, $3)", [P, CREATOR, "c".repeat(64)]);
  await addAgreement(db, P, "d".repeat(64));
  await db.query("insert into public.creator_users (creator_id, user_id) values ($1, $2)", [CREATOR, USER]);
});
afterAll(() => db.close());
// Envelopes and consents cannot be deleted, so each test runs in a transaction that is undone.
beforeEach(() => db.exec("begin"));
afterEach(() => db.exec("rollback"));

describe("which of a creator's agreements is in force", () => {
  it.each([
    [["a", "b", "c"]], [["a", "c", "b"]], [["b", "a", "c"]], [["b", "c", "a"]], [["c", "a", "b"]], [["c", "b", "a"]],
  ])("made as a, b, c and recorded as %j: c", async (order) => {
    await envelope("a", 1);
    await envelope("b", 2);
    await envelope("c", 3);
    for (const ref of order) await record(ref);
    expect(await inForce()).toBe("c");
    expect((await db.query("select 1 from public.consents")).rows).toHaveLength(3);
  });

  // Every pair of key modes, in both orders of recording. "a" is made before "b".
  it.each([
    ["live", "live", "b"], ["live", "test", "a"], ["test", "live", "b"], ["test", "test", "b"],
  ].flatMap(([a, b, wins]) => [["a", "b"], ["b", "a"]].map((order) => ({ a, b, wins, order }))))(
    "a made with a $a key, then b with a $b key, recorded as $order: $wins", async ({ a, b, wins, order }) => {
      await envelope("a", 1, { mode: a });
      await envelope("b", 2, { mode: b });
      for (const ref of order) await record(ref);
      expect(await inForce()).toBe(wins);
      expect(await state()).toBe(a === "test" && b === "test" ? "revenue agreement (C3) was signed in test mode" : "accepted");
    },
  );

  it("a live agreement made before a refusal stays out, also when a test agreement came after the refusal", async () => {
    await envelope("live", 1);
    await record(null, "refused");
    await db.query("insert into public.esign_envelopes (provider, envelope_id, kind, product_id, signer_id, text_version, provider_mode, created_at) values ('firma', 'test', $1, $2, $3, 'v0.4', 'test', clock_timestamp())", [C3, P, USER]);
    await record("test");
    expect(await inForce()).toBe("test");
    await record("live");
    expect(await inForce()).toBe("test");
  });

  it("a live agreement takes over from a consent without a recorded envelope only when it was made later", async () => {
    await envelope("early", 1);
    await record("x");
    await record("early");
    expect(await inForce()).toBe("x");
    await db.query("insert into public.esign_envelopes (provider, envelope_id, kind, product_id, signer_id, text_version, provider_mode, created_at) values ('firma', 'later', $1, $2, $3, 'v0.4', 'live', clock_timestamp())", [C3, P, USER]);
    await record("later");
    expect(await inForce()).toBe("later");
  });

  it("the late one names only itself, and the audit log says so", async () => {
    await envelope("old", 1);
    await envelope("new", 2);
    await record("new");
    const late = await record("old");
    const { rows } = await db.query("select supersedes, supersedes_ids::text[] as ids from public.consents where id = $1", [late]);
    expect(rows).toEqual([{ supersedes: null, ids: [late] }]);
    const audit = await db.query<{ late: boolean }>("select (details->>'recorded_late')::boolean as late from public.audit_log order by id");
    expect(audit.rows.map((r) => r.late)).toEqual([false, true]);
  });

  it("a refusal wins over an agreement made before it, and not over one made after it", async () => {
    await envelope("before", 1);
    await record(null, "refused");
    await record("before");
    expect(await inForce()).toBeNull();
    await db.query("insert into public.esign_envelopes (provider, envelope_id, kind, product_id, signer_id, text_version, provider_mode, created_at) values ('firma', 'after', $1, $2, $3, 'v0.4', 'live', clock_timestamp())", [C3, P, USER]);
    await record("after");
    expect(await inForce()).toBe("after");
  });

  it("a refusal always ends the agreement in force", async () => {
    await envelope("a", 1);
    await record("a");
    await record(null, "refused");
    expect(await inForce()).toBeNull();
  });

  it.each([
    ["no recorded envelope", async () => {}],
    ["an envelope of another signer", () => envelope("x", 1, { signer: u(801) })],
    ["an envelope of another provider", () => envelope("x", 1, { provider: "other" })],
  ])("with %s the time of recording counts, as before", async (_case, arrange) => {
    await arrange();
    await envelope("a", 2);
    await record("a");
    await record("x");
    expect(await inForce()).toBe("x");
  });

  it("a consent without a recorded envelope takes over and opens no sale", async () => {
    await envelope("a", 1);
    await record("a");
    await record("x");
    expect(await state()).toBe("revenue agreement (C3) has no recorded envelope");
  });

  it("other consents still retire the one before them", async () => {
    const first = await record(null, "given", "C1_data_accuracy");
    const second = await record(null, "given", "C1_data_accuracy");
    const { rows } = await db.query("select supersedes::text, supersedes_ids::text[] as ids from public.consents where id = $1", [second]);
    expect(rows).toEqual([{ supersedes: first, ids: [first] }]);
  });

  it("can be applied twice", async () => {
    await db.exec(ORDER);
    await envelope("a", 1);
    await record("a");
    expect(await inForce()).toBe("a");
  });
});
