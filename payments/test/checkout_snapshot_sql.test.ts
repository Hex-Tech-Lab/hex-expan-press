// Parity: supabase/migrations/20261222120000_checkout_snapshot.sql against the TypeScript gate the route uses today.
// Runs the real SQL (strict_active_consent_kinds from its migration, plus the snapshot) in pglite, on a minimal schema.
import fs from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { normalizeSha256, strictActiveConsentKinds, strictChainHead, type ConsentChainRow } from "../../web/src/lib/consent-chain.ts";
import { productPriceUsd } from "../../web/src/lib/product-purchasable.ts";

const ROOT = new URL("../../", import.meta.url);
const read = (rel: string) => fs.readFileSync(new URL(rel, ROOT), "utf8");

/** The strict chain resolver and its revoke, copied from its migration by its own markers (no second copy to drift). */
function strictResolverSql(): string {
  const src = read("supabase/migrations/20261116142329_consents_supersedes_set.sql");
  const start = src.indexOf("create or replace function public.strict_active_consent_kinds");
  const revoke = src.indexOf("revoke all on function public.strict_active_consent_kinds", start);
  if (start < 0 || revoke < 0) throw new Error("strict_active_consent_kinds not found in its migration");
  return src.slice(start, src.indexOf(";", revoke) + 1);
}

const SNAPSHOT_SQL = read("supabase/migrations/20261222120000_checkout_snapshot.sql");
const GOOD = "a".repeat(64);
const OTHER = "b".repeat(64);

const SCHEMA = `
  create type public.consent_kind as enum ('C1_data_accuracy', 'C2_release_approval', 'C3_revenue_split');
  create table public.creators (id uuid primary key, handle text not null unique, is_house boolean not null default false);
  create table public.products (
    id uuid primary key, store_product_id text, creator_id uuid references public.creators(id),
    slug text not null, release_sha256 text, release_path text, checkout_mode text,
    paddle_price_id text, price_usd numeric, unique (creator_id, slug)
  );
  create table public.consents (
    id uuid primary key, creator_id uuid not null references public.creators(id),
    product_id uuid references public.products(id), kind public.consent_kind not null, decision text not null,
    document_sha256 text, supersedes uuid, supersedes_ids uuid[] not null default '{}'
  );
  create table public.product_rails (product_id uuid references public.products(id), provider text, weight int, checkout_url text, active boolean);
  create table public.house_release_pins (product_id uuid primary key references public.products(id), sha256 text not null);
  -- As on the live databases: anon holds SELECT but RLS has no policy for it; house_release_pins has no grant at all.
  grant select on public.products, public.consents, public.product_rails to anon, authenticated;
  alter table public.products enable row level security;
  alter table public.consents enable row level security;
  alter table public.product_rails enable row level security;
  alter table public.house_release_pins enable row level security;
`;

const CREATOR = "00000000-0000-4000-8000-00000000c001";
const CREATOR2 = "00000000-0000-4000-8000-00000000c002";
const PRODUCT = "00000000-0000-4000-8000-00000000d001";
const OTHER_PRODUCT = "00000000-0000-4000-8000-00000000d002";
const PRODUCT_NULL_OWNER = "00000000-0000-4000-8000-00000000d003";
const HOUSE_CREATOR = "00000000-0000-4000-8000-00000000c009";
const HOUSE_PRODUCT = "00000000-0000-4000-8000-00000000d009";

type Row = ConsentChainRow & { creator_id: string; document_sha256: string | null };
const c = (id: string, kind: string, decision: string, product: string | null, extra: Partial<Row> = {}): Row => ({
  id, kind, decision, product_id: product, creator_id: CREATOR, document_sha256: null, supersedes: null, supersedes_ids: [], ...extra,
});
const C1 = "C1_data_accuracy";
const C2 = "C2_release_approval";
const C3 = "C3_revenue_split";

const ZERO = "0".repeat(64);
const id = (n: number) => `20000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
/** One given head per kind (ids 1, 2, 3), the C2 approving `sha`. */
const given = (sha: string | null = GOOD): Row[] => [
  c(id(1), C1, "given", PRODUCT),
  c(id(2), C2, "given", PRODUCT, { document_sha256: sha }),
  c(id(3), C3, "given", PRODUCT),
];

type Scenario = {
  name: string;
  release: string | null;
  rows: Row[];
  ownerless?: boolean;
  mode?: string | null; // default live
  price?: string | null; // default 9.99
  expected: string | null; // null = allowed
};

const SCENARIOS: Scenario[] = [
  { name: "all three given, C2 hash matches", release: GOOD, expected: null, rows: [
    c("10000000-0000-4000-8000-000000000001", C1, "given", PRODUCT),
    c("10000000-0000-4000-8000-000000000002", C2, "given", PRODUCT, { document_sha256: GOOD }),
    c("10000000-0000-4000-8000-000000000003", C3, "given", PRODUCT),
  ] },
  { name: "C3 missing", release: GOOD, expected: "consents_not_active", rows: [
    c("10000000-0000-4000-8000-000000000011", C1, "given", PRODUCT),
    c("10000000-0000-4000-8000-000000000012", C2, "given", PRODUCT, { document_sha256: GOOD }),
  ] },
  { name: "C1 refused", release: GOOD, expected: "consents_not_active", rows: [
    c("10000000-0000-4000-8000-000000000021", C1, "refused", PRODUCT),
    c("10000000-0000-4000-8000-000000000022", C2, "given", PRODUCT, { document_sha256: GOOD }),
    c("10000000-0000-4000-8000-000000000023", C3, "given", PRODUCT),
  ] },
  { name: "C2 approves a different hash", release: GOOD, expected: "release_hash_mismatch", rows: [
    c("10000000-0000-4000-8000-000000000031", C1, "given", PRODUCT),
    c("10000000-0000-4000-8000-000000000032", C2, "given", PRODUCT, { document_sha256: OTHER }),
    c("10000000-0000-4000-8000-000000000033", C3, "given", PRODUCT),
  ] },
  { name: "release hash invalid", release: "not-a-hash", expected: "release_hash_mismatch", rows: [
    c("10000000-0000-4000-8000-000000000041", C1, "given", PRODUCT),
    c("10000000-0000-4000-8000-000000000042", C2, "given", PRODUCT, { document_sha256: GOOD }),
    c("10000000-0000-4000-8000-000000000043", C3, "given", PRODUCT),
  ] },
  { name: "C1 superseded by a later given row (single pointer)", release: GOOD, expected: null, rows: [
    c("10000000-0000-4000-8000-000000000051", C1, "given", PRODUCT),
    c("10000000-0000-4000-8000-000000000052", C1, "given", PRODUCT, { supersedes: "10000000-0000-4000-8000-000000000051" }),
    c("10000000-0000-4000-8000-000000000053", C2, "given", PRODUCT, { document_sha256: GOOD }),
    c("10000000-0000-4000-8000-000000000054", C3, "given", PRODUCT),
  ] },
  { name: "C1 fork: two given heads", release: GOOD, expected: "consents_not_active", rows: [
    c("10000000-0000-4000-8000-000000000061", C1, "given", PRODUCT),
    c("10000000-0000-4000-8000-000000000062", C1, "given", PRODUCT),
    c("10000000-0000-4000-8000-000000000063", C2, "given", PRODUCT, { document_sha256: GOOD }),
    c("10000000-0000-4000-8000-000000000064", C3, "given", PRODUCT),
  ] },
  { name: "C1 set supersession via supersedes_ids", release: GOOD, expected: null, rows: [
    c("10000000-0000-4000-8000-000000000071", C1, "given", PRODUCT),
    c("10000000-0000-4000-8000-000000000072", C1, "given", PRODUCT),
    c("10000000-0000-4000-8000-000000000073", C1, "given", PRODUCT, { supersedes_ids: ["10000000-0000-4000-8000-000000000071", "10000000-0000-4000-8000-000000000072"] }),
    c("10000000-0000-4000-8000-000000000074", C2, "given", PRODUCT, { document_sha256: GOOD }),
    c("10000000-0000-4000-8000-000000000075", C3, "given", PRODUCT),
  ] },
  { name: "cross-kind pointer does not supersede", release: GOOD, expected: null, rows: [
    c("10000000-0000-4000-8000-000000000081", C1, "given", PRODUCT),
    c("10000000-0000-4000-8000-000000000082", C3, "given", PRODUCT, { supersedes: "10000000-0000-4000-8000-000000000081" }),
    c("10000000-0000-4000-8000-000000000083", C2, "given", PRODUCT, { document_sha256: GOOD }),
  ] },
  { name: "another product's C1 does not count", release: GOOD, expected: "consents_not_active", rows: [
    c("10000000-0000-4000-8000-000000000091", C1, "given", OTHER_PRODUCT),
    c("10000000-0000-4000-8000-000000000092", C2, "given", PRODUCT, { document_sha256: GOOD }),
    c("10000000-0000-4000-8000-000000000093", C3, "given", PRODUCT),
  ] },
  { name: "product has no owner", release: GOOD, ownerless: true, expected: "owner_unresolvable", rows: [] },
  { name: "C1 revoked: a refused row supersedes the given one", release: GOOD, expected: "consents_not_active", rows: [
    ...given(),
    c(id(4), C1, "refused", PRODUCT, { supersedes: id(1) }),
  ] },
  { name: "C2 revoked by a refused row that carries the release hash", release: GOOD, expected: "consents_not_active", rows: [
    ...given(),
    c(id(4), C2, "refused", PRODUCT, { supersedes: id(2), document_sha256: GOOD }),
  ] },
  { name: "C3 revoked through supersedes_ids", release: GOOD, expected: "consents_not_active", rows: [
    ...given(),
    c(id(4), C3, "refused", PRODUCT, { supersedes_ids: [id(3)] }),
  ] },
  { name: "decision 'revoked' is not given", release: GOOD, expected: "consents_not_active", rows: [
    ...given(),
    c(id(4), C1, "revoked", PRODUCT, { supersedes: id(1) }),
  ] },
  { name: "a refused row that supersedes nothing leaves two heads", release: GOOD, expected: "consents_not_active", rows: [
    ...given(),
    c(id(4), C3, "refused", PRODUCT),
  ] },
  { name: "given again after a refusal", release: GOOD, expected: null, rows: [
    ...given(),
    c(id(4), C1, "refused", PRODUCT, { supersedes: id(1) }),
    c(id(5), C1, "given", PRODUCT, { supersedes: id(4) }),
  ] },
  { name: "one row retires a fork through supersedes and supersedes_ids together", release: GOOD, expected: null, rows: [
    ...given(),
    c(id(4), C1, "refused", PRODUCT),
    c(id(5), C1, "given", PRODUCT, { supersedes: id(1), supersedes_ids: [id(4)] }),
  ] },
  { name: "C2 fork: two given heads, both with the release hash", release: GOOD, expected: "consents_not_active", rows: [
    ...given(),
    c(id(4), C2, "given", PRODUCT, { document_sha256: GOOD }),
  ] },
  { name: "C2 superseded (single pointer) by an approval of another release", release: GOOD, expected: "release_hash_mismatch", rows: [
    ...given(),
    c(id(4), C2, "given", PRODUCT, { supersedes: id(2), document_sha256: OTHER }),
  ] },
  { name: "C2 superseded (set) by an approval of another release", release: GOOD, expected: "release_hash_mismatch", rows: [
    ...given(),
    c(id(4), C2, "given", PRODUCT, { supersedes_ids: [id(2)], document_sha256: OTHER }),
  ] },
  { name: "C2 superseded by an approval of the current release", release: OTHER, expected: null, rows: [
    ...given(),
    c(id(4), C2, "given", PRODUCT, { supersedes_ids: [id(2)], document_sha256: OTHER }),
  ] },
  { name: "C2 given only for another product", release: GOOD, expected: "consents_not_active", rows: [
    c(id(1), C1, "given", PRODUCT),
    c(id(2), C2, "given", OTHER_PRODUCT, { document_sha256: GOOD }),
    c(id(3), C3, "given", PRODUCT),
  ] },
  { name: "another product's matching C2 does not rescue a mismatch", release: GOOD, expected: "release_hash_mismatch", rows: [
    c(id(1), C1, "given", PRODUCT),
    c(id(2), C2, "given", PRODUCT, { document_sha256: OTHER }),
    c(id(3), C3, "given", PRODUCT),
    c(id(4), C2, "given", OTHER_PRODUCT, { document_sha256: GOOD }),
  ] },
  { name: "another product's C2 head does not make this product's C2 a fork", release: GOOD, expected: null, rows: [
    ...given(),
    c(id(4), C2, "given", OTHER_PRODUCT, { document_sha256: OTHER }),
  ] },
  { name: "a refused C2 for another product that supersedes this one retires it", release: GOOD, expected: "consents_not_active", rows: [
    ...given(),
    c(id(4), C2, "refused", OTHER_PRODUCT, { supersedes: id(2) }),
  ] },
  { name: "consents of another creator do not count", release: GOOD, expected: "consents_not_active", rows:
    given().map((r) => ({ ...r, creator_id: CREATOR2 })) },
  { name: "another creator's row cannot supersede", release: GOOD, expected: null, rows: [
    ...given(),
    c(id(4), C1, "refused", PRODUCT, { creator_id: CREATOR2, supersedes: id(1) }),
    c(id(5), C2, "given", PRODUCT, { creator_id: CREATOR2, supersedes_ids: [id(2)], document_sha256: OTHER }),
  ] },
  { name: "another creator's C2 hash is not used", release: OTHER, expected: "release_hash_mismatch", rows: [
    ...given(),
    c(id(4), C2, "given", PRODUCT, { creator_id: CREATOR2, document_sha256: OTHER }),
  ] },
  { name: "a row that supersedes itself is not a head", release: GOOD, expected: "consents_not_active", rows: [
    c(id(1), C1, "given", PRODUCT, { supersedes: id(1) }),
    c(id(2), C2, "given", PRODUCT, { document_sha256: GOOD }),
    c(id(3), C3, "given", PRODUCT),
  ] },
  { name: "no consents at all", release: GOOD, expected: "consents_not_active", rows: [] },
  { name: "release hash null", release: null, expected: "release_hash_mismatch", rows: given() },
  { name: "C2 hash null", release: GOOD, expected: "release_hash_mismatch", rows: given(null) },
  { name: "both hashes all zero", release: ZERO, expected: "release_hash_mismatch", rows: given(ZERO) },
  { name: "both hashes malformed but equal", release: "g".repeat(64), expected: "release_hash_mismatch", rows: given("g".repeat(64)) },
  { name: "both hashes blank", release: "", expected: "release_hash_mismatch", rows: given("") },
  { name: "gated product with every consent", release: GOOD, mode: "gated", expected: "not_launched", rows: given() },
  { name: "checkout_mode 'paddle' is not launched", release: GOOD, mode: "paddle", expected: "not_launched", rows: given() },
  { name: "checkout_mode null is not launched", release: GOOD, mode: null, expected: "not_launched", rows: given() },
  { name: "sandbox product passes the same gate", release: GOOD, mode: "sandbox", expected: null, rows: given() },
  { name: "sandbox product without consents", release: GOOD, mode: "sandbox", expected: "consents_not_active", rows: [] },
  { name: "price null", release: GOOD, price: null, expected: "product_unpriced", rows: given() },
  { name: "price zero", release: GOOD, price: "0", expected: "product_unpriced", rows: given() },
  { name: "price NaN", release: GOOD, price: "NaN", expected: "product_unpriced", rows: given() },
];

async function freshDb(): Promise<PGlite> {
  const db = new PGlite();
  // Supabase provides these roles; pglite does not.
  await db.exec(`do $$ begin
    if not exists (select 1 from pg_roles where rolname = 'anon') then create role anon nologin; end if;
    if not exists (select 1 from pg_roles where rolname = 'authenticated') then create role authenticated nologin; end if;
  end $$;`);
  await db.exec(SCHEMA);
  await db.exec(strictResolverSql());
  await db.exec(SNAPSHOT_SQL);
  return db;
}

/** The route's gate verdict, computed with the TypeScript helpers it uses today. */
function tsVerdict(s: Scenario): string | null {
  const mode = s.mode === undefined ? "live" : s.mode;
  if (mode !== "live" && mode !== "sandbox") return "not_launched";
  if (productPriceUsd(s.price === undefined ? 9.99 : s.price) === null) return "product_unpriced";
  if (s.ownerless) return "owner_unresolvable";
  const rows = s.rows.filter((r) => r.creator_id === CREATOR); // the route reads the owner's rows only
  const active = strictActiveConsentKinds(rows, PRODUCT);
  if (!(active.has(C1) && active.has(C2) && active.has(C3))) return "consents_not_active";
  const release = normalizeSha256(s.release);
  const head = strictChainHead(rows, PRODUCT, C2) as Row | null;
  const approved = normalizeSha256(head?.document_sha256);
  if (!release || !approved || approved !== release) return "release_hash_mismatch";
  return null;
}

async function seed(db: PGlite, s: Scenario) {
  await db.exec(`insert into public.creators (id, handle) values ('${CREATOR}', 'maker'), ('${CREATOR2}', 'other');`);
  await db.exec(`insert into public.products (id, store_product_id, creator_id, slug, release_sha256, checkout_mode, paddle_price_id, price_usd)
    values ('${PRODUCT}', 'sp_1', ${s.ownerless ? "null" : `'${CREATOR}'`}, 'book', ${s.release === null ? "null" : `'${s.release}'`}, 'live', 'pri_1', 9.99),
           ('${OTHER_PRODUCT}', 'sp_2', '${CREATOR}', 'other', '${GOOD}', 'live', 'pri_2', 5),
           ('${PRODUCT_NULL_OWNER}', 'sp_3', null, 'orphan', '${GOOD}', 'live', 'pri_3', 1);`);
  await db.query("update public.products set checkout_mode = $2, price_usd = $3, release_path = 'secret/path.pdf' where id = $1", [
    PRODUCT, s.mode === undefined ? "live" : s.mode, s.price === undefined ? "9.99" : s.price,
  ]);
  await insertConsents(db, s.rows);
}

async function insertConsents(db: PGlite, rows: Row[]) {
  for (const r of rows) {
    await db.query(
      `insert into public.consents (id, creator_id, product_id, kind, decision, document_sha256, supersedes, supersedes_ids)
       values ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [r.id, r.creator_id, r.product_id, r.kind, r.decision, r.document_sha256, r.supersedes, r.supersedes_ids ?? []],
    );
  }
}

type Snapshot = {
  status: string;
  product: Record<string, unknown>;
  gate: { kind: string; allowed: boolean; reason: string | null };
  rails: Array<Record<string, unknown>>;
};

async function snapshot(db: PGlite, ref: string | null) {
  const r = await db.query<{ s: unknown }>("select public.checkout_snapshot($1)::text as s", [ref]);
  return JSON.parse(String(r.rows[0].s)) as Snapshot;
}

// One instance for the whole file: each case runs in a transaction that is rolled back.
let db: PGlite;
beforeAll(async () => { db = await freshDb(); });
afterAll(async () => { await db?.close(); });
beforeEach(async () => { await db.exec("begin"); });
afterEach(async () => { await db.exec("rollback"); });

/** Runs `fn` and undoes it, optionally as another role. A failed statement inside does not end the case's transaction. */
async function scratch<T>(fn: () => Promise<T>, role?: string): Promise<T> {
  await db.exec("savepoint scratch");
  try {
    if (role) await db.exec(`set local role ${role}`);
    return await fn();
  } finally {
    await db.exec("rollback to savepoint scratch; release savepoint scratch");
  }
}

describe("checkout_snapshot gate parity with the TypeScript gate", () => {
  for (const s of SCENARIOS) {
    it(s.name, async () => {
      await seed(db, s);
      const out = await snapshot(db, PRODUCT);
      expect(out.status).toBe("ok");
      expect(tsVerdict(s)).toBe(s.expected);
      expect(out.gate).toEqual({ kind: "creator", allowed: s.expected === null, reason: s.expected });
    });
  }

  it("house product: pin must match the release hash", async () => {
    for (const [pin, want] of [[GOOD, null], [OTHER, "release_hash_mismatch"]] as const) {
      const out = await scratch(async () => {
        await db.exec(`insert into public.creators (id, handle, is_house) values ('${HOUSE_CREATOR}', 'house', true);
          insert into public.products (id, store_product_id, creator_id, slug, release_sha256, checkout_mode, paddle_price_id, price_usd)
          values ('${HOUSE_PRODUCT}', 'sp_h', '${HOUSE_CREATOR}', 'title', '${GOOD}', 'live', 'pri_h', 12);
          insert into public.house_release_pins (product_id, sha256) values ('${HOUSE_PRODUCT}', '${pin}');`);
        return snapshot(db, HOUSE_PRODUCT);
      });
      expect(out.gate).toEqual({ kind: "house", allowed: want === null, reason: want });
    }
  });

  it("resolution: id, handle/slug, bare slug ambiguous, bare slug needs handle, not found", async () => {
    await seed(db, SCENARIOS[0]);
    await db.exec(`insert into public.products (id, store_product_id, creator_id, slug, release_sha256, checkout_mode, price_usd)
      values ('00000000-0000-4000-8000-00000000d010', 'sp_x', '${CREATOR2}', 'book', '${GOOD}', 'live', 3);`);
    expect((await snapshot(db, PRODUCT)).status).toBe("ok");
    expect((await snapshot(db, "maker/book")).status).toBe("ok");
    expect((await snapshot(db, "other/book")).status).toBe("ok");
    expect((await snapshot(db, "book")).status).toBe("ambiguous");
    expect((await snapshot(db, "other")).status).toBe("needs_handle");
    expect((await snapshot(db, "nope")).status).toBe("not_found");
    expect((await snapshot(db, "00000000-0000-4000-8000-00000000ffff")).status).toBe("not_found");
  });

  it("returns no consent rows, document hashes, release hash or creator id", async () => {
    await seed(db, SCENARIOS[0]);
    const text = JSON.stringify(await snapshot(db, PRODUCT));
    expect(text).not.toContain(GOOD);
    expect(text).not.toContain(CREATOR);
    expect(text).not.toContain("10000000-0000-4000-8000-000000000001");
    expect(text).not.toContain("C1_data_accuracy");
  });

  it("rails come back ordered by weight, with the route's fields only", async () => {
    await seed(db, SCENARIOS[0]);
    await db.exec(`insert into public.product_rails (product_id, provider, weight, checkout_url, active) values
      ('${PRODUCT}', 'paddle', 1, 'https://pay.example/p', true),
      ('${PRODUCT}', 'whop', 5, 'https://whop.example/w', true);`);
    const out = await snapshot(db, PRODUCT);
    expect(out.rails.map((r) => r.provider)).toEqual(["whop", "paddle"]);
    expect(Object.keys(out.rails[0]).sort()).toEqual(["active", "checkout_url", "provider", "weight"]);
  });
});

/** A chain generator with a fixed seed, so a failure repeats. Weighted to the shapes that decide the gate. */
function randomRows(seed: number): Row[] {
  let x = seed * 2654435761 >>> 0 || 1;
  const pick = <T,>(...xs: T[]): T => {
    x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; x >>>= 0;
    return xs[x % xs.length];
  };
  const rows = given(pick(GOOD, GOOD, OTHER));
  const extra = pick(0, 1, 2, 3, 4);
  for (let n = 4; n < 4 + extra; n += 1) {
    const earlier = () => id(pick(...Array.from({ length: n - 1 }, (_, i) => i + 1)));
    const target = rows[pick(...rows.keys())];
    rows.push(c(id(n), pick(target.kind, target.kind, C1, C2, C3), pick("given", "given", "given", "refused"), pick(PRODUCT, PRODUCT, PRODUCT, OTHER_PRODUCT), {
      creator_id: pick(CREATOR, CREATOR, CREATOR, CREATOR2),
      document_sha256: pick(GOOD, GOOD, OTHER),
      supersedes: pick(target.id, target.id, null, earlier()),
      supersedes_ids: pick<string[]>([], [], [earlier()], [earlier(), earlier()]),
    }));
  }
  return rows;
}

describe("checkout_snapshot against hostile data and callers", () => {
  beforeEach(async () => {
    await seed(db, { name: "", release: GOOD, rows: [], expected: null });
    await db.exec(`insert into public.creators (id, handle, is_house) values ('${HOUSE_CREATOR}', 'house', true);
      insert into public.products (id, store_product_id, creator_id, slug, release_sha256, checkout_mode, paddle_price_id, price_usd)
      values ('${HOUSE_PRODUCT}', 'sp_h', '${HOUSE_CREATOR}', 'title', '${GOOD}', 'live', 'pri_h', 12);
      insert into public.product_rails (product_id, provider, weight, checkout_url, active) values
        ('${PRODUCT}', 'whop', 5, 'https://whop.example/w', true),
        ('${PRODUCT}', 'fungies', 9, 'https://fungies.example/off', false),
        ('${HOUSE_PRODUCT}', 'whop', 5, 'https://whop.example/h', true);`);
  });

  it("matches the TypeScript gate on 200 generated consent histories", async () => {
    const seen = new Map<string | null, number>();
    for (let n = 1; n <= 200; n += 1) {
      const rows = randomRows(n);
      const want = tsVerdict({ name: "", release: GOOD, rows, expected: null });
      seen.set(want, (seen.get(want) ?? 0) + 1);
      const { gate } = await scratch(async () => { await insertConsents(db, rows); return snapshot(db, PRODUCT); });
      expect(gate, `seed ${n}: ${JSON.stringify(rows)}`).toEqual({ kind: "creator", allowed: want === null, reason: want });
    }
    for (const outcome of [null, "consents_not_active", "release_hash_mismatch"]) expect(seen.get(outcome) ?? 0).toBeGreaterThan(20);
  });

  const RAW_HASHES: Array<[string, string | null]> = [
    ["plain", GOOD], ["upper case", GOOD.toUpperCase()], ["space padded", `  ${GOOD} `], ["upper case and padded", ` ${GOOD.toUpperCase()} `],
    ["other", OTHER], ["63 chars", GOOD.slice(1)], ["65 chars", `${GOOD}a`], ["inner space", `${GOOD.slice(0, 32)} ${GOOD.slice(33)}`],
    ["non-hex", `${GOOD.slice(1)}g`], ["two lines", `${GOOD}\n${GOOD}`], ["all zero", ZERO], ["padded all zero", ` ${ZERO} `], ["empty", ""], ["blank", "   "], ["null", null],
  ];
  // normalizeSha256 trims any whitespace; the SQL trims spaces only, as launch_block_reason does. It may only refuse more.
  const STRICTER_IN_SQL: Array<[string, string]> = [["trailing newline", `${GOOD}\n`], ["leading tab", `\t${GOOD}`], ["no-break space", `\u00a0${GOOD}`]];

  type Place = [where: string, write: (raw: string | null) => Promise<unknown>, ref: string];
  const PLACES: Place[] = [
    ["release_sha256 of a creator product", async (raw) => {
      await insertConsents(db, given());
      await db.query("update public.products set release_sha256 = $2 where id = $1", [PRODUCT, raw]);
    }, PRODUCT],
    ["C2 document_sha256", (raw) => insertConsents(db, given(raw)), PRODUCT],
    ["release_sha256 of a house product", async (raw) => {
      await db.query("insert into public.house_release_pins (product_id, sha256) values ($1, $2)", [HOUSE_PRODUCT, GOOD]);
      await db.query("update public.products set release_sha256 = $2 where id = $1", [HOUSE_PRODUCT, raw]);
    }, HOUSE_PRODUCT],
    ["house pin", async (raw) => {
      if (raw !== null) await db.query("insert into public.house_release_pins (product_id, sha256) values ($1, $2)", [HOUSE_PRODUCT, raw]);
    }, HOUSE_PRODUCT],
  ];
  for (const [where, write, ref] of PLACES) {
    it(`compares hashes as normalizeSha256 does: ${where}`, async () => {
      for (const [name, raw] of RAW_HASHES) {
        const { gate } = await scratch(async () => { await write(raw); return snapshot(db, ref); });
        const allowed = normalizeSha256(raw) === GOOD;
        expect(gate, name).toMatchObject({ allowed, reason: allowed ? null : "release_hash_mismatch" });
      }
      for (const [name, raw] of STRICTER_IN_SQL) {
        const { gate } = await scratch(async () => { await write(raw); return snapshot(db, ref); });
        expect(gate, name).toMatchObject({ allowed: false, reason: "release_hash_mismatch" });
      }
    });
  }

  it("house product: refused without a valid pin, and creator consents do not replace the pin", async () => {
    const house = (pin: string | null, release: string | null = GOOD) => scratch(async () => {
      if (pin !== null) await db.query("insert into public.house_release_pins (product_id, sha256) values ($1, $2)", [HOUSE_PRODUCT, pin]);
      await db.query("update public.products set release_sha256 = $2 where id = $1", [HOUSE_PRODUCT, release]);
      await insertConsents(db, given().map((r) => ({ ...r, creator_id: HOUSE_CREATOR, product_id: HOUSE_PRODUCT })));
      return snapshot(db, HOUSE_PRODUCT);
    });
    const refused = { kind: "house", allowed: false, reason: "release_hash_mismatch" };
    expect((await house(GOOD)).gate).toEqual({ kind: "house", allowed: true, reason: null });
    for (const [pin, release] of [[null, GOOD], [OTHER, GOOD], [ZERO, ZERO], ["", ""], ["nope", "nope"], [GOOD, null], [null, null]] as const) {
      const out = await house(pin, release);
      expect(out.gate).toEqual(refused);
      expect(out.rails).toEqual([]);
    }
  });

  it("house product: a pin for another product does not count, and a gated or unpriced house title is refused", async () => {
    const pin = (product: string) => db.query("insert into public.house_release_pins (product_id, sha256) values ($1, $2)", [product, GOOD]);
    expect((await scratch(async () => { await pin(PRODUCT); return snapshot(db, HOUSE_PRODUCT); })).gate.reason).toBe("release_hash_mismatch");
    for (const [set, reason] of [["checkout_mode = 'gated'", "not_launched"], ["price_usd = null", "product_unpriced"]] as const) {
      const out = await scratch(async () => {
        await pin(HOUSE_PRODUCT);
        await db.exec(`update public.products set ${set} where id = '${HOUSE_PRODUCT}'`);
        return snapshot(db, HOUSE_PRODUCT);
      });
      expect(out.gate).toEqual({ kind: "house", allowed: false, reason });
      expect(out.rails).toEqual([]);
    }
  });

  it("a house pin does not open a creator product", async () => {
    const out = await scratch(async () => {
      await db.query("insert into public.house_release_pins (product_id, sha256) values ($1, $2)", [PRODUCT, GOOD]);
      return snapshot(db, PRODUCT);
    });
    expect(out.gate).toEqual({ kind: "creator", allowed: false, reason: "consents_not_active" });
  });

  it("an allowed answer has exactly the expected keys and values", async () => {
    const out = await scratch(async () => { await insertConsents(db, given()); return snapshot(db, "maker/book"); });
    expect(out).toEqual({
      status: "ok",
      product: {
        id: PRODUCT, store_product_id: "sp_1", checkout_mode: "live", paddle_price_id: "pri_1", price_usd: 9.99,
        creators: { handle: "maker", is_house: false },
      },
      gate: { kind: "creator", allowed: true, reason: null },
      rails: [{ provider: "whop", weight: 5, checkout_url: "https://whop.example/w", active: true }], // the inactive rail is left out
    });
  });

  it("a refused product keeps the same keys but gives no rail and no provider price id", async () => {
    const refusals: Array<[string, string, Row[]]> = [
      ["not_launched", "update public.products set checkout_mode = 'gated'", given()],
      ["product_unpriced", "update public.products set price_usd = null", given()],
      ["consents_not_active", "select 1", []],
      ["release_hash_mismatch", "select 1", given(OTHER)],
      ["owner_unresolvable", "update public.products set creator_id = null", given()],
    ];
    for (const [reason, sql, rows] of refusals) {
      const out = await scratch(async () => { await insertConsents(db, rows); await db.exec(sql); return snapshot(db, PRODUCT); });
      expect(out.gate).toEqual({ kind: "creator", allowed: false, reason });
      expect(out.rails).toEqual([]);
      expect(out.product.paddle_price_id).toBeNull();
      expect(Object.keys(out).sort()).toEqual(["gate", "product", "rails", "status"]);
      expect(Object.keys(out.product).sort()).toEqual(["checkout_mode", "creators", "id", "paddle_price_id", "price_usd", "store_product_id"]);
      expect(JSON.stringify(out)).not.toMatch(/https:|pri_1|secret|sha256|creator_id|C[123]_/);
      for (const hidden of [GOOD, OTHER, CREATOR, id(1), id(2)]) expect(JSON.stringify(out)).not.toContain(hidden);
    }
  });

  it("bare slug: 0, 1 and 2 matches, with nothing but the status", async () => {
    expect(await snapshot(db, "nothere")).toEqual({ status: "not_found" });
    expect(await snapshot(db, "book")).toEqual({ status: "needs_handle" });
    expect(await scratch(async () => {
      await db.query("insert into public.products (id, creator_id, slug) values ($1, $2, 'book')", [id(99), CREATOR2]);
      return snapshot(db, "book");
    })).toEqual({ status: "ambiguous" });
  });

  it("hostile references resolve to nothing and change nothing", async () => {
    const hostile = [
      null, "", " ", "/", "//", "maker/", "/book", "maker//book", " maker/book", "maker/book ", "MAKER/BOOK", "other/book",
      "'; drop table public.consents; --", "maker/book' or '1'='1", "maker/' or true --", "%", "maker/%", "mak_r/book", "maker\\/book",
      `${PRODUCT}' or true`, `${PRODUCT}\n`, ` ${PRODUCT}`, `{${PRODUCT}}`, PRODUCT.replaceAll("-", ""), "00000000-0000-0000-0000-000000000000",
      "x".repeat(1_000_000), `maker/${"x".repeat(1_000_000)}`, "/".repeat(100_000), "\u{1F4DA}", "\u0130/\u212a",
    ];
    for (const ref of hostile) expect(await snapshot(db, ref), String(ref).slice(0, 60)).toEqual({ status: "not_found" });
    expect((await db.query("select 1 from public.products")).rows).toHaveLength(4);
  });

  it("an upper-case id resolves, and a third path part is ignored as the route ignores it", async () => {
    expect((await snapshot(db, PRODUCT.toUpperCase())).product.id).toBe(PRODUCT);
    const ref = "maker/book/extra/parts";
    expect(ref.split("/").slice(0, 2)).toEqual(["maker", "book"]);
    expect((await snapshot(db, ref)).product.id).toBe(PRODUCT);
  });

  it("anon can call the function, but reads no row of the tables under it", async () => {
    await insertConsents(db, given());
    await db.query("insert into public.house_release_pins (product_id, sha256) values ($1, $2)", [HOUSE_PRODUCT, GOOD]);
    for (const ref of [PRODUCT, HOUSE_PRODUCT]) {
      const out = await scratch(() => snapshot(db, ref), "anon");
      expect(out.gate.allowed).toBe(true);
      expect(out.rails).toHaveLength(1);
    }
    for (const table of ["products", "consents", "product_rails"]) {
      const count = () => db.query<{ n: number }>(`select count(*)::int as n from public.${table}`);
      expect((await count()).rows[0].n, table).toBeGreaterThan(0);
      expect((await scratch(count, "anon")).rows[0].n, table).toBe(0);
    }
    await expect(scratch(() => db.query("select * from public.house_release_pins"), "anon"))
      .rejects.toThrow("permission denied for table house_release_pins");
  });

  it("neither anon nor authenticated can execute strict_active_consent_kinds", async () => {
    for (const role of ["anon", "authenticated"]) {
      expect((await scratch(() => snapshot(db, PRODUCT), role)).status).toBe("ok");
      await expect(scratch(() => db.query("select * from public.strict_active_consent_kinds($1, $2)", [CREATOR, PRODUCT]), role))
        .rejects.toThrow("permission denied for function strict_active_consent_kinds");
    }
  });

  it("is a stable definer function with an empty search_path and no PUBLIC execute", async () => {
    const { rows } = await db.query(`select prosecdef, provolatile, proconfig,
        (select array_agg(case when a.grantee = 0 then 'PUBLIC' else a.grantee::regrole::text end order by 1)
           from aclexplode(proacl) a where a.grantee <> proowner) as grantees
      from pg_catalog.pg_proc where oid = 'public.checkout_snapshot(text)'::regprocedure`);
    expect(rows).toEqual([{ prosecdef: true, provolatile: "s", proconfig: ['search_path=""'], grantees: ["anon", "authenticated"] }]);
    await db.exec("create role nobody_special nologin");
    await expect(scratch(() => snapshot(db, PRODUCT), "nobody_special")).rejects.toThrow("permission denied for function checkout_snapshot");
  });

  it("ignores a caller's search_path and shadow tables", async () => {
    const out = await scratch(async () => {
      await db.exec(`create schema evil;
        create table evil.house_release_pins (product_id uuid, sha256 text);
        insert into evil.house_release_pins values ('${HOUSE_PRODUCT}', '${GOOD}');
        create temp table house_release_pins (product_id uuid, sha256 text);
        insert into pg_temp.house_release_pins values ('${HOUSE_PRODUCT}', '${GOOD}');
        set local search_path = evil, public;`);
      return snapshot(db, HOUSE_PRODUCT);
    });
    expect(out.gate.allowed).toBe(false);
  });
});
