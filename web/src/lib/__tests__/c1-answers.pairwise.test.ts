// Runs the real submit_consent and submit_review_answer with the rules of migration 20261231030000 in-process (PGlite).
// Rows: docs/testing/pairwise/c1_answers.model.txt. The expected results come from the rules in the migration's header.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { anchorPageOf } from "../review-anchor";

const migration = (name: string) => readFileSync(new URL(`../../../../supabase/migrations/${name}.sql`, import.meta.url), "utf8");
const pairwise = (kind: string) => fileURLToPath(new URL(`../../../../docs/testing/pairwise/c1_answers.${kind}`, import.meta.url));
const rowsText = readFileSync(pairwise("rows.tsv"), "utf8");
const [header, ...lines] = rowsText.trim().split(/\r?\n/).map((line) => line.split("\t"));
type Row = Record<"Write" | "Questions" | "Answered" | "C1" | "Target" | "By", string>;
const rows = lines.map((values) => Object.fromEntries(values.map((value, i) => [header[i], value])) as Row);

const SCHEMA = `
  create role anon; create role authenticated; create role service_role;
  create schema auth; create schema private; create schema storage;
  create table storage.buckets (id text primary key, name text not null, public boolean, file_size_limit bigint, allowed_mime_types text[]);
  create table auth.users (id uuid primary key);
  create function private.forbid_mutation() returns trigger language plpgsql as $$ begin raise exception 'append-only'; end $$;
  create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('test.uid', true), '')::uuid $$;
  create function auth.role() returns text language sql stable as $$ select 'authenticated'::text $$;
  create function auth.jwt() returns jsonb language sql stable as $$ select '{}'::jsonb $$;
  create table public.creator_users (creator_id uuid not null, user_id uuid not null);
  create function private.my_creator_ids() returns setof uuid language sql stable security definer as $$ select creator_id from public.creator_users where user_id = auth.uid() $$;
  create type public.consent_kind as enum ('C1_data_accuracy', 'C2_release_approval', 'C3_revenue_split');
  create table public.products (id uuid primary key, creator_id uuid, release_sha256 text);
  create table public.audit_log (id bigint generated always as identity primary key, at timestamptz not null default now(), actor uuid, creator_id uuid, event text not null, details jsonb not null default '{}');
  create table public.review_items (id uuid primary key, product_id uuid not null references public.products(id), code text not null, anchor jsonb);
  create table public.review_answers (
    id uuid primary key default gen_random_uuid(), item_id uuid not null references public.review_items(id), choice text, free_text text,
    answered_by uuid not null, answered_at timestamptz not null default now()
  );
  create table public.consents (
    id uuid primary key default gen_random_uuid(), kind public.consent_kind not null, product_id uuid not null, creator_id uuid not null,
    decision text not null check (decision in ('given', 'refused')), text_version text not null,
    document_sha256 text not null check (document_sha256 ~ '^[0-9a-f]{64}$'), typed_name text not null check (length(trim(typed_name)) >= 2),
    signed_by uuid not null, auth_provider text not null, ip inet, user_agent text, external_ref text, evidence_path text,
    supersedes uuid references public.consents(id), signed_at timestamptz not null default now()
  );
  alter table public.review_items enable row level security;
  alter table public.review_answers enable row level security;
  create policy review_items_read on public.review_items for select to authenticated
    using (product_id in (select p.id from public.products p where p.creator_id in (select private.my_creator_ids())));
  create policy review_answers_read on public.review_answers for select to authenticated using (answered_by = (select auth.uid()));
  grant usage on schema public, private, auth to authenticated;
  grant select on public.review_items, public.review_answers, public.products to authenticated;
  grant execute on function private.my_creator_ids() to authenticated;
`;
const u = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const [BOOK, CREATOR, FIRST, SECOND, STRANGER, OTHER_BOOK, OTHER_CREATOR] = [1, 2, 3, 4, 5, 6, 7].map(u);
const [Q1, Q2, Q3, HIDDEN] = [11, 12, 13, 14].map(u);
const ZERO = "0".repeat(64);
const SHOWN = '{"page": 3}';
const RULES = migration("20261231030000_answers_and_consent_c1");

let db: PGlite;
const as = (user: string) => db.query("select set_config('test.uid', $1, false)", [user]);
const question = (id: string, anchor: string | null = SHOWN, book = BOOK) =>
  db.query("insert into public.review_items (id, product_id, code, anchor) values ($1, $2, $4, $3::jsonb)", [id, book, anchor, id.slice(-2)]);
const answer = (item: string, text = "yes") => db.query("select public.submit_review_answer($1::uuid, $2, null)", [item, text]);
const c1 = (decision = "given") =>
  db.query("select public.submit_consent($1::uuid, 'C1_data_accuracy', $2, 'v1.4', $3, 'Jane Example', null::inet, 'ua', 'email')", [BOOK, decision, ZERO]);
const count = async (table: string) => (await db.query<{ n: number }>(`select count(*)::int as n from public.${table}`)).rows[0].n;

beforeAll(async () => {
  db = new PGlite();
  await db.exec(SCHEMA);
  for (const name of ["20260927000000_submit_review_answer_rpc", "20261116142329_consents_supersedes_set", "20261224191500_esign_envelopes", "20261225040000_agreement_order", "20261226130000_consent_inputs", "20261230130000_consent_wording_v1_4"]) await db.exec(migration(name));
  await db.exec(RULES);
  await db.exec(RULES); // safe to apply twice
  await db.query("insert into public.products (id, creator_id) values ($1, $2), ($3, $4)", [BOOK, CREATOR, OTHER_BOOK, OTHER_CREATOR]);
  await db.query("insert into public.creator_users values ($1, $2), ($1, $3), ($4, $5)", [CREATOR, FIRST, SECOND, OTHER_CREATOR, STRANGER]);
}, 60_000);
afterAll(() => db.close());
beforeEach(async () => {
  await db.exec("begin");
  await as(FIRST);
});
afterEach(() => db.exec("rollback"));

/** Brings C1 to the state of the row. Q1 and Q2 stand for questions from before it. */
async function record(state: string): Promise<void> {
  if (state === "none") return;
  if (state === "refused") return void (await c1("refused"));
  await c1();
  if (state === "forked") {
    await db.query(
      `insert into public.consents (kind, product_id, creator_id, decision, text_version, document_sha256, typed_name, signed_by, auth_provider, signed_at)
       values ('C1_data_accuracy', $1, $2, 'refused', 'v1.4', $3, 'Jane Example', $4, 'email', clock_timestamp())`,
      [BOOK, CREATOR, ZERO, FIRST],
    );
  }
}

async function writeC1(r: Row): Promise<RegExp | null> {
  const before = r.C1 !== "none" && r.C1 !== "refused";
  if (r.Questions === "all_hidden") await question(HIDDEN, null);
  if (r.Questions === "some_hidden") await question(HIDDEN, null);
  if (before && r.Questions === "none") {
    await record(r.C1);
    if (r.C1 === "given_twice") await c1();
    return null;
  }
  if (before) {
    // Signed while Q1 was the only shown question; Q2 came later.
    await question(Q1);
    await answer(Q1);
    await record(r.C1);
    if (r.C1 === "given_twice") await c1();
    await question(Q2);
    if (r.Answered === "all") await answer(Q2);
    if (r.Answered === "none") await question(Q3);
    return r.Answered === "all" ? null : /questions are still open/;
  }
  await record(r.C1);
  if (r.Questions === "none") return null;
  if (r.Questions === "all_hidden") return /questions are not ready/;
  await question(Q1);
  await question(Q2);
  if (r.Answered !== "none") await answer(Q1);
  if (r.Answered === "all") await answer(Q2);
  return r.Answered === "all" ? null : /questions are still open/;
}

async function writeAnswer(r: Row): Promise<{ target: string; why: RegExp | null }> {
  await question(Q1);
  await answer(Q1);
  await record(r.C1);
  if (r.Target === "signed") {
    if (r.C1 === "given_twice") await c1();
    return { target: Q1, why: r.C1.startsWith("given") ? /already signed for/ : null };
  }
  if (r.Target === "new") {
    if (r.C1 === "given_twice") await c1();
    await question(Q3);
    return { target: Q3, why: null };
  }
  await question(Q3);
  await answer(Q3);
  // Signing once more covers the later answer too.
  if (r.C1 === "given_twice") await c1();
  return { target: Q3, why: r.C1 === "given_twice" ? /already signed for/ : null };
}

describe("consent C1 and the answers it stands on", () => {
  it("the rows are what PICT makes from the model", () => {
    expect(execFileSync("/usr/local/bin/pict", [pairwise("model.txt"), "/o:6"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] })).toBe(rowsText);
  });

  it.each(rows)("$Write: questions $Questions, answered $Answered, C1 $C1, target $Target, by $By", async (r) => {
    if (r.Write === "c1") {
      const why = await writeC1(r);
      await as(r.By === "same_person" ? FIRST : SECOND);
      const before = await count("consents");
      if (why) return expect(c1()).rejects.toThrow(why);
      await c1();
      expect(await count("consents")).toBe(before + 1);
      const { rows: late } = await db.query("select 1 from public.review_answers where answered_at > (select max(signed_at) from public.consents)");
      expect(late).toEqual([]);
      return;
    }
    const { target, why } = await writeAnswer(r);
    await as(r.By === "same_person" ? FIRST : SECOND);
    const before = await count("review_answers");
    if (why) return expect(answer(target, "no")).rejects.toThrow(why);
    await answer(target, "no");
    expect(await count("review_answers")).toBe(before + 1);
  });

  it("the other book's consent and answers do not count", async () => {
    await question(Q1);
    await question(Q2, SHOWN, OTHER_BOOK);
    await answer(Q1);
    await c1();
    await as(STRANGER);
    await answer(Q2);
    await answer(Q2, "changed");
  });

  it("an answer written with a time of its own still gets the time of the write", async () => {
    await question(Q1);
    await answer(Q1);
    await c1();
    await question(Q2);
    await db.query("insert into public.review_answers (item_id, choice, answered_by, answered_at) values ($1, 'x', $2, '2020-01-01')", [Q2, FIRST]);
    const { rows: covered } = await db.query("select 1 from public.review_answers where item_id = $1 and answered_at <= (select max(signed_at) from public.consents)", [Q2]);
    expect(covered).toEqual([]);
  });

  it("a consent written with a time of its own gets the time of the write", async () => {
    await question(Q1);
    await answer(Q1);
    await db.query(
      `insert into public.consents (kind, product_id, creator_id, decision, text_version, document_sha256, typed_name, signed_by, auth_provider, signed_at)
       values ('C1_data_accuracy', $1, $2, 'given', 'v1.4', $3, 'Jane Example', $4, 'email', '2020-01-01')`,
      [BOOK, CREATOR, ZERO, FIRST],
    );
    await expect(answer(Q1, "no")).rejects.toThrow(/already signed for/);
  });

  it("a question that is not shown takes no answer, so nobody signs for it unseen", async () => {
    await question(HIDDEN, null);
    await expect(answer(HIDDEN)).rejects.toThrow(/not shown yet/);
  });

  it("an answer after the signature gets the later time, also when the clock was set back", async () => {
    await question(Q1);
    await answer(Q1);
    await c1();
    await db.exec("alter table public.consents disable trigger user; update public.consents set signed_at = clock_timestamp() + interval '1 hour'; alter table public.consents enable trigger user");
    await question(Q2);
    await answer(Q2);
    const { rows: covered } = await db.query("select 1 from public.review_answers where item_id = $1 and answered_at <= (select max(signed_at) from public.consents)", [Q2]);
    expect(covered).toEqual([]);
    await answer(Q2, "changed");
  });

  it("a refusal of C1 is recorded while questions are open", async () => {
    await question(Q1);
    await c1("refused");
    expect(await count("consents")).toBe(1);
  });

  it("a book signed before whose questions are all hidden now cannot be signed again", async () => {
    await question(Q1);
    await answer(Q1);
    await c1();
    await db.query("update public.review_items set anchor = null");
    await expect(c1()).rejects.toThrow(/questions are not ready/);
  });

  // An older snapshot would not see what was written while the transaction waited for the lock.
  it.each([
    ["an answer", () => answer(Q1), /an answer requires READ COMMITTED/],
    ["a consent", () => c1(), /requires READ COMMITTED/],
  ])("%s is refused in a transaction with a fixed snapshot", async (_what, write, why) => {
    await db.exec("rollback; begin isolation level repeatable read");
    await as(FIRST);
    await question(Q1);
    await expect(write()).rejects.toThrow(why);
  });

  it("every member reads all answers about the creator's books, and nobody else does", async () => {
    await question(Q1);
    await answer(Q1);
    const seenBy = async (user: string) => {
      await as(user);
      await db.exec("set local role authenticated");
      const { rows: seen } = await db.query("select item_id from public.review_answers");
      await db.exec("reset role");
      return seen.length;
    };
    expect([await seenBy(FIRST), await seenBy(SECOND), await seenBy(STRANGER)]).toEqual([1, 1, 0]);
  });

  it("the bucket of the agreements is private and takes PDF files only", async () => {
    const { rows: buckets } = await db.query("select public, allowed_mime_types from storage.buckets where id = 'legal-docs'");
    expect(buckets).toEqual([{ public: false, allowed_mime_types: ["application/pdf"] }]);
  });

  const ANCHORS = [
    null, {}, [], "3", 3, true, { page: 3 }, { page: 0 }, { page: -1 }, { page: 2.5 }, { page: 3.0 }, { page: "3" }, { page: null }, { page: true }, { page: 1e300 },
    { page: 9007199254740991 }, { page: 9007199254740992 }, { touchpoints: [] }, { touchpoints: [{ page: 4 }] }, { touchpoints: [{ page: "4" }], page: 5 },
    { touchpoints: [null], page: 5 }, { touchpoints: [null, { page: 4 }] }, { touchpoints: { 0: { page: 4 } } }, { touchpoints: "x", page: 2 }, { touchpoints: [{}] },
  ];
  it.each(ANCHORS.map((anchor) => [JSON.stringify(anchor), anchor]))("a question is shown by the same rule as on the page: %s", async (text, anchor) => {
    const { rows: found } = await db.query<{ shown: boolean }>("select private.review_item_is_shown($1::jsonb) as shown", [text]);
    expect(found[0].shown).toBe(anchorPageOf(anchor) !== null);
  });
});
