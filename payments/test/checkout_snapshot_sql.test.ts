// Parity: supabase/migrations/20261222120000_checkout_snapshot.sql against the TypeScript gate the route uses today.
// Runs the real SQL (strict_active_consent_kinds from its migration, plus the snapshot) in pglite, on a minimal schema.
import fs from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { describe, expect, it } from "vitest";
import { normalizeSha256, strictActiveConsentKinds, strictChainHead, type ConsentChainRow } from "../../web/src/lib/consent-chain.ts";

const ROOT = new URL("../../", import.meta.url);
const read = (rel: string) => fs.readFileSync(new URL(rel, ROOT), "utf8");

/** The strict chain resolver, copied from its migration by its own markers (no second copy to drift). */
function strictResolverSql(): string {
  const src = read("supabase/migrations/20261116142329_consents_supersedes_set.sql");
  const start = src.indexOf("create or replace function public.strict_active_consent_kinds");
  const end = src.indexOf("revoke all on function public.strict_active_consent_kinds", start);
  if (start < 0 || end < 0) throw new Error("strict_active_consent_kinds not found in its migration");
  return src.slice(start, end);
}

const SNAPSHOT_SQL = read("supabase/migrations/20261222120000_checkout_snapshot.sql");
const GOOD = "a".repeat(64);
const OTHER = "b".repeat(64);

const SCHEMA = `
  create table public.creators (id uuid primary key, handle text not null unique, is_house boolean not null default false);
  create table public.products (
    id uuid primary key, store_product_id text, creator_id uuid references public.creators(id),
    slug text not null, release_sha256 text, checkout_mode text not null default 'live',
    paddle_price_id text, price_usd numeric, unique (creator_id, slug)
  );
  create table public.consents (
    id uuid primary key, creator_id uuid not null references public.creators(id),
    product_id uuid references public.products(id), kind text not null, decision text not null,
    document_sha256 text, supersedes uuid, supersedes_ids uuid[] not null default '{}'
  );
  create table public.product_rails (product_id uuid references public.products(id), provider text, weight int, checkout_url text, active boolean);
  create table public.house_release_pins (product_id uuid primary key references public.products(id), sha256 text not null);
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

type Scenario = {
  name: string;
  release: string | null;
  rows: Row[];
  ownerless?: boolean;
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
    c("10000000-0000-4000-8000-000000000084", C3, "given", PRODUCT),
  ] },
  { name: "another product's C1 does not count", release: GOOD, expected: "consents_not_active", rows: [
    c("10000000-0000-4000-8000-000000000091", C1, "given", OTHER_PRODUCT),
    c("10000000-0000-4000-8000-000000000092", C2, "given", PRODUCT, { document_sha256: GOOD }),
    c("10000000-0000-4000-8000-000000000093", C3, "given", PRODUCT),
  ] },
  { name: "product has no owner", release: GOOD, ownerless: true, expected: "owner_unresolvable", rows: [] },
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
  if (s.ownerless) return "owner_unresolvable";
  const active = strictActiveConsentKinds(s.rows, PRODUCT);
  if (!(active.has(C1) && active.has(C2) && active.has(C3))) return "consents_not_active";
  const release = normalizeSha256(s.release);
  const head = strictChainHead(s.rows, PRODUCT, C2) as Row | null;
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
  for (const r of s.rows) {
    await db.query(
      `insert into public.consents (id, creator_id, product_id, kind, decision, document_sha256, supersedes, supersedes_ids)
       values ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [r.id, r.creator_id, r.product_id, r.kind, r.decision, r.document_sha256, r.supersedes, r.supersedes_ids ?? []],
    );
  }
}

async function snapshot(db: PGlite, ref: string) {
  const r = await db.query<{ s: unknown }>("select public.checkout_snapshot($1)::text as s", [ref]);
  return JSON.parse(String(r.rows[0].s)) as Record<string, any>;
}

describe("checkout_snapshot gate parity with the TypeScript gate", () => {
  for (const s of SCENARIOS) {
    it(s.name, async () => {
      const db = await freshDb();
      try {
        await seed(db, s);
        const out = await snapshot(db, PRODUCT);
        expect(out.status).toBe("ok");
        expect(out.gate.kind).toBe("creator");
        expect(out.gate.reason).toBe(tsVerdict(s));
        expect(out.gate.allowed).toBe(tsVerdict(s) === null);
      } finally {
        await db.close();
      }
    });
  }

  it("house product: pin must match the release hash", async () => {
    for (const [pin, want] of [[GOOD, null], [OTHER, "release_hash_mismatch"]] as const) {
      const db = await freshDb();
      try {
        await db.exec(`insert into public.creators (id, handle, is_house) values ('${HOUSE_CREATOR}', 'house', true);
          insert into public.products (id, store_product_id, creator_id, slug, release_sha256, checkout_mode, paddle_price_id, price_usd)
          values ('${HOUSE_PRODUCT}', 'sp_h', '${HOUSE_CREATOR}', 'title', '${GOOD}', 'live', 'pri_h', 12);
          insert into public.house_release_pins (product_id, sha256) values ('${HOUSE_PRODUCT}', '${pin}');`);
        const out = await snapshot(db, HOUSE_PRODUCT);
        expect(out.gate.kind).toBe("house");
        expect(out.gate.reason).toBe(want);
        expect(out.gate.allowed).toBe(want === null);
      } finally {
        await db.close();
      }
    }
  });

  it("resolution: id, handle/slug, bare slug ambiguous, bare slug needs handle, not found", async () => {
    const db = await freshDb();
    try {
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
    } finally {
      await db.close();
    }
  });

  it("returns no consent rows, document hashes, release hash or creator id", async () => {
    const db = await freshDb();
    try {
      await seed(db, SCENARIOS[0]);
      const text = JSON.stringify(await snapshot(db, PRODUCT));
      expect(text).not.toContain(GOOD);
      expect(text).not.toContain(CREATOR);
      expect(text).not.toContain("10000000-0000-4000-8000-000000000001");
      expect(text).not.toContain("C1_data_accuracy");
    } finally {
      await db.close();
    }
  });

  it("rails come back ordered by weight, with the route's fields only", async () => {
    const db = await freshDb();
    try {
      await seed(db, SCENARIOS[0]);
      await db.exec(`insert into public.product_rails (product_id, provider, weight, checkout_url, active) values
        ('${PRODUCT}', 'paddle', 1, 'https://pay.example/p', true),
        ('${PRODUCT}', 'whop', 5, 'https://whop.example/w', true);`);
      const out = await snapshot(db, PRODUCT);
      expect(out.rails.map((r: any) => r.provider)).toEqual(["whop", "paddle"]);
      expect(Object.keys(out.rails[0]).sort()).toEqual(["active", "checkout_url", "provider", "weight"]);
    } finally {
      await db.close();
    }
  });
});
