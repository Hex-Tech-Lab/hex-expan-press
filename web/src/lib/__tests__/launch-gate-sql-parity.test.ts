// Sprint 17 parity: the products_launch_gate trigger's SQL chain resolver must
// agree with strictActiveConsentKinds / strictChainHead (the checkout route's
// resolver). Runs the real migration in an in-process Postgres (pglite) — no
// network, no keys.
//
// Deliberate SQL/TS difference: payments/src/launch_gate.ts (assertLaunchConsents)
// also refuses launch when GLOBAL.payments.sale_contacts_capture_enabled is off
// or when public.sale_contacts is missing or unreadable. SQL launch_block_reason
// does NOT check that because Postgres cannot read the TypeScript settings registry.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// Capture is on here, so the parity cases compare the rules both gates share (the switch is covered in launch_gate_contacts.test.ts).
vi.mock("../../../../payments/src/settings_registry.ts", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../../../../payments/src/settings_registry.ts")>();
  return { ...orig, saleContactsCaptureOn: () => true };
});
import { assertLaunchConsents } from "../../../../payments/src/launch_gate";
import { GLOBAL } from "../../../../payments/src/settings_registry";
import { AGREEMENT_REFUSAL } from "../agreement-in-force";
import { strictActiveConsentKinds } from "../consent-chain";
import {
  addAgreement,
  CREATOR_TERMS_TABLE_SQL,
  creatorTermsRow,
  insertCreatorTerms,
  TERM_BY_OWNER,
  TERMS_VALUES,
  type CreatorTermsFixtureRow,
} from "./support/creator_terms";
import { launchGateMigrations, migrationsNamingTheGate, NOT_LOADED } from "./support/launch_gate_migrations";

// Minimal stand-ins for the tables/types the migration depends on.
const SCHEMA = `
  create role anon; create role authenticated; create role service_role;
  create type public.consent_kind as enum ('C1_data_accuracy', 'C2_release_approval', 'C3_revenue_split');
  create table public.creators (id uuid primary key, handle text not null unique, display_name text not null);
  create table public.products (
    id uuid primary key, creator_id uuid, release_sha256 text, release_path text,
    checkout_mode text check (checkout_mode in ('gated','live','sandbox','paddle'))
  );
  create table public.consents (
    id uuid primary key, kind public.consent_kind not null, product_id uuid, creator_id uuid,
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
const CREATOR = u(900);
const OTHER_CREATOR = u(901);
const P1 = u(100);
const P2 = u(200);
const SHA = "c".repeat(64);
const addressOf = (sha: string) => `release/${sha.toLowerCase()}/Book.pdf`;
const SIGNER = u(700);
const OTHER_SIGNER = u(701);
const KINDS = ["C1_data_accuracy", "C2_release_approval", "C3_revenue_split"];

interface Row {
  id: string;
  kind: string;
  decision: string;
  product_id: string;
  creator_id?: string;
  supersedes: string | null;
  supersedes_ids?: string[];
  document_sha256?: string | null;
}
const r = (id: number, kind: string, decision: string, product = P1, supersedes: number | null = null, extra: Partial<Row> = {}): Row => ({
  id: u(id),
  kind,
  decision,
  product_id: product,
  supersedes: supersedes === null ? null : u(supersedes),
  document_sha256: kind === "C2_release_approval" ? SHA : null,
  ...extra,
});
const allGiven = (): Row[] => [r(1, KINDS[0], "given"), r(2, KINDS[1], "given"), r(3, KINDS[2], "given")];

const FIXTURES: Record<string, Row[]> = {
  "all given": allGiven(),
  "empty chain": [],
  "C2 missing": [r(1, KINDS[0], "given"), r(3, KINDS[2], "given")],
  "C2 refused": [r(1, KINDS[0], "given"), r(2, KINDS[1], "refused"), r(3, KINDS[2], "given")],
  "C2 superseded by refusal": [...allGiven(), r(4, KINDS[1], "refused", P1, 2)],
  "C2 refusal superseded by given": [r(1, KINDS[0], "given"), r(2, KINDS[1], "refused"), r(4, KINDS[1], "given", P1, 2), r(3, KINDS[2], "given")],
  "two C2 heads (fork)": [...allGiven(), r(4, KINDS[1], "given")],
  "C2 fork given+refused": [...allGiven(), r(4, KINDS[1], "refused")],
  "cross-product supersession": [...allGiven(), r(4, KINDS[1], "given", P2, 2)],
  "cross-kind pointer ignored": [...allGiven(), r(4, KINDS[2], "given", P2, 2)],
  "dangling supersedes pointer": [...allGiven().filter((x) => x.kind !== KINDS[1]), r(2, KINDS[1], "given", P1, 777)],
  "other product only": [r(1, KINDS[0], "given", P2), r(2, KINDS[1], "given", P2), r(3, KINDS[2], "given", P2)],
  "other creator's rows are not in scope": [...allGiven(), r(4, KINDS[1], "refused", P1, 2, { creator_id: OTHER_CREATOR })],
  // Set supersession (supersedes_ids): one given successor retires a whole C1 fork.
  "C1 fork retired by set": [r(1, KINDS[0], "given"), r(4, KINDS[0], "refused"), r(5, KINDS[0], "given", P1, 4, { supersedes_ids: [u(1), u(4)] }), r(2, KINDS[1], "given"), r(3, KINDS[2], "given")],
  // Set naming only one head: the other head stays visible, so C1 is not active.
  "C1 fork, set names one head": [r(1, KINDS[0], "given"), r(4, KINDS[0], "refused"), r(5, KINDS[0], "given", P1, 1, { supersedes_ids: [u(1)] }), r(2, KINDS[1], "given"), r(3, KINDS[2], "given")],
  // Set-retired C2 fork: the successor's hash is the one the launch gate compares.
  "C2 fork retired by set (given)": [r(1, KINDS[0], "given"), r(2, KINDS[1], "given"), r(4, KINDS[1], "refused"), r(3, KINDS[2], "given"), r(5, KINDS[1], "given", P1, 4, { supersedes_ids: [u(2), u(4)] })],
};

let db: PGlite;

const ENVELOPE = "env_1";
const PDF_SHA = "d".repeat(64);
const LIVE = { envelope_id: ENVELOPE, kind: KINDS[2], product_id: P1, signer_id: SIGNER, provider_mode: "live", creator_split_pct: TERM_BY_OWNER.creator as string | null, document_sha256: PDF_SHA as string | null };
/** Stored without the check against the recorded agreement: the tests need requests that were replaced later. */
const addEnvelope = async (e: typeof LIVE) => {
  await db.exec("alter table public.esign_envelopes disable trigger esign_envelopes_recorded_agreement");
  await db.query(
    "insert into public.esign_envelopes (provider, envelope_id, kind, product_id, signer_id, text_version, provider_mode, creator_split_pct, document_sha256) values ('firma', $1, $2, $3, $4, 'v1.1', $5, $6, $7)",
    [e.envelope_id, e.kind, e.product_id, e.signer_id, e.provider_mode, e.creator_split_pct, e.document_sha256],
  );
  await db.exec("alter table public.esign_envelopes enable trigger esign_envelopes_recorded_agreement");
};

/** Runs on creator_terms without the rules of ADR 0118: for rows that stand there from before, and to set up a book without a share. */
async function withoutTheRule(run: () => Promise<unknown>) {
  await db.exec("alter table public.creator_terms disable trigger creator_terms_match_agreement");
  await run();
  await db.exec("alter table public.creator_terms enable trigger creator_terms_match_agreement");
}
const dropTerms = () => withoutTheRule(() => db.query("delete from public.creator_terms"));
async function insertAsBeforeTheRule(terms: CreatorTermsFixtureRow[]) {
  await withoutTheRule(async () => {
    for (const t of terms) {
      await insertCreatorTerms(db, { creatorId: t.creator_id, productId: t.product_id, effectiveFrom: t.effective_from, value: t.creator_split_pct });
    }
  });
}

async function load(rows: Row[], release: string | null = SHA, mode = "gated", envelope: typeof LIVE | null = LIVE) {
  // audit_launch_events is append-only (no truncate/delete), so the fixture
  // reset briefly disables its guards — superuser-only, as in production.
  await db.exec(`
    truncate public.consents;
    delete from public.creator_terms;
    delete from public.house_release_pins;
    alter table public.audit_launch_events disable trigger user;
    truncate public.audit_launch_events;
    alter table public.audit_launch_events enable trigger user;
    alter table public.esign_envelopes disable trigger user;
    truncate public.esign_envelopes;
    alter table public.esign_envelopes enable trigger user;
    delete from public.launch_gate_settings;
    delete from public.product_agreements;
    delete from public.products;
    delete from public.creators;
  `);
  await db.query("insert into public.creators (id, handle, display_name, is_house) values ($1, 'creator_main', 'Creator Main', false)", [CREATOR]);
  await db.query("insert into public.creators (id, handle, display_name, is_house) values ($1, 'creator_other', 'Creator Other', false)", [OTHER_CREATOR]);
  for (const p of [P1, P2]) {
    await db.query("insert into public.products (id, creator_id, release_sha256, release_path, checkout_mode) values ($1, $2, $3, $4, $5)", [p, CREATOR, release, addressOf(release ?? SHA), mode]);
    await insertCreatorTerms(db, { creatorId: CREATOR, productId: p, value: TERM_BY_OWNER.creator });
    await addAgreement(db, p, PDF_SHA, envelope?.creator_split_pct ?? undefined);
  }
  for (const x of rows) {
    await db.query(
      "insert into public.consents (id, kind, product_id, creator_id, decision, document_sha256, supersedes, supersedes_ids, external_ref, signed_by) values ($1, $2, $3, $4, $5, $6, $7, $8::uuid[], $9, $10)",
      [x.id, x.kind, x.product_id, x.creator_id ?? CREATOR, x.decision, x.document_sha256 ?? null, x.supersedes, x.supersedes_ids ?? [], x.kind === KINDS[2] ? ENVELOPE : null, SIGNER],
    );
  }
  if (envelope) await addEnvelope(envelope);
}

beforeAll(async () => {
  db = new PGlite();
  await db.exec(SCHEMA);
  for (const { sql } of launchGateMigrations()) await db.exec(sql);
  await db.query("insert into auth.users values ($1), ($2)", [SIGNER, OTHER_SIGNER]);
});

describe("SQL strict_active_consent_kinds ≡ TS strictActiveConsentKinds", () => {
  for (const [name, rows] of Object.entries(FIXTURES)) {
    for (const product of [P1, P2]) {
      it(`${name} (${product === P1 ? "P1" : "P2"})`, async () => {
        await load(rows);
        const { rows: sql } = await db.query<{ k: string }>("select public.strict_active_consent_kinds($1, $2) as k", [CREATOR, product]);
        // The route reads the creator's chain only (consents.creator_id = owner).
        const ts = strictActiveConsentKinds(rows.filter((x) => (x.creator_id ?? CREATOR) === CREATOR), product);
        expect(sql.map((x) => x.k).sort()).toEqual([...ts].sort());
      });
    }
  }
});

describe("the migrations under test", () => {
  it("include the first and the current version of the gate, and the envelope table", () => {
    const names = launchGateMigrations().map((m) => m.name);
    expect(names).toEqual(expect.arrayContaining(["20261009000000_launch_trigger_and_audit.sql", "20261224191500_esign_envelopes.sql", "20261226140000_launch_gate_release_path.sql"]));
  });

  it("leave out only files that still name the gate, so the list of exceptions holds no old entry", () => {
    expect(migrationsNamingTheGate()).toEqual(expect.arrayContaining(Object.keys(NOT_LOADED)));
  });

  it.each(["anon", "authenticated"])("do not let %s run the gate function directly", async (role) => {
    const { rows } = await db.query<{ may: boolean }>("select has_function_privilege($1, 'public.enforce_launch_gate()', 'execute') as may", [role]);
    expect(rows[0].may).toBe(false);
  });
});

describe("products_launch_gate trigger", () => {
  const goLive = () => db.query("update public.products set checkout_mode = 'live' where id = $1", [P1]);
  const auditCount = async () => (await db.query<{ n: number }>("select count(*)::int as n from public.audit_launch_events")).rows[0].n;

  beforeEach(async () => {
    await load(allGiven());
  });

  it("allows the transition when consents verify and the C2 hash matches, and writes an audit event", async () => {
    await goLive();
    const { rows } = await db.query<{ product_id: string; release_sha256: string }>("select product_id, release_sha256 from public.audit_launch_events");
    expect(rows).toEqual([{ product_id: P1, release_sha256: SHA }]);
  });

  it("matches the hash case-insensitively", async () => {
    await load(allGiven(), SHA.toUpperCase());
    await goLive();
    expect(await auditCount()).toBe(1);
  });

  it.each([
    ["a mismatched release hash", "d".repeat(64), /release hash mismatch/],
    ["a null release hash", null, /no valid release_sha256/],
    ["an all-zero release hash", "0".repeat(64), /no valid release_sha256/],
  ])("blocks on %s and writes no audit event", async (_label, release, msg) => {
    await load(allGiven(), release);
    await expect(goLive()).rejects.toThrow(msg);
    expect(await auditCount()).toBe(0);
  });

  it("refuses a live transition under REPEATABLE READ (stale-snapshot guard)", async () => {
    // Under RR the snapshot predates the advisory-lock wait, so the gate must
    // refuse rather than verify against it. A passing update here would mean
    // PGlite ignored the isolation level, so the assertion also proves the
    // setting is honoured.
    await db.exec("begin isolation level repeatable read");
    try {
      await expect(goLive()).rejects.toThrow(/requires READ COMMITTED/);
    } finally {
      await db.exec("rollback");
    }
    expect(await auditCount()).toBe(0);
  });

  it("still allows a live transition under READ COMMITTED with the guard in place", async () => {
    await db.exec("begin isolation level read committed");
    try {
      await goLive();
    } finally {
      await db.exec("commit");
    }
    expect(await auditCount()).toBe(1);
  });

  it("blocks when consents do not verify (C2 superseded by refusal)", async () => {
    await load(FIXTURES["C2 superseded by refusal"]);
    await expect(goLive()).rejects.toThrow(/consents/);
  });

  it("blocks when the C2 head (not a superseded row) carries a different hash", async () => {
    await load([...allGiven(), r(4, KINDS[1], "given", P1, 2, { document_sha256: "e".repeat(64) })]);
    await expect(goLive()).rejects.toThrow(/release hash mismatch/);
  });

  it("blocks an INSERT that arrives already live", async () => {
    await expect(
      db.query("insert into public.products (id, creator_id, release_sha256, checkout_mode) values ($1, $2, $3, 'live')", [u(300), CREATOR, SHA]),
    ).rejects.toThrow(/launch blocked/);
  });

  it("does not re-check or re-audit when the product is already live", async () => {
    await goLive();
    await db.query("update public.products set checkout_mode = 'live' where id = $1", [P1]);
    expect(await auditCount()).toBe(1);
  });

  it("leaves non-live transitions alone", async () => {
    await load([]);
    await db.query("update public.products set checkout_mode = 'sandbox' where id = $1", [P1]);
    expect(await auditCount()).toBe(0);
  });

  it("records the effective session role as the launch actor, not the definer", async () => {
    await db.exec("grant select, update on public.products to service_role; set role service_role;");
    try {
      await goLive();
    } finally {
      await db.exec("reset role;");
    }
    const { rows } = await db.query<{ launched_by: string }>("select launched_by from public.audit_launch_events");
    expect(rows[0].launched_by).toMatch(/^service_role \(session /);
  });
});

describe("live-product changes are re-verified (AGY finding 1)", () => {
  const OTHER = "d".repeat(64);
  const auditCount = async () => (await db.query<{ n: number }>("select count(*)::int as n from public.audit_launch_events")).rows[0].n;

  beforeEach(async () => {
    await load(allGiven());
    await db.query("update public.products set checkout_mode = 'live' where id = $1", [P1]);
  });

  it("blocks changing a live product's release hash to one C2 never approved", async () => {
    await expect(db.query("update public.products set release_sha256 = $2 where id = $1", [P1, OTHER])).rejects.toThrow(/release hash mismatch/);
    expect(await auditCount()).toBe(1);
  });

  it("allows a live hash change the C2 head approved, and audits the re-verified release", async () => {
    await db.query("insert into public.consents (id, kind, product_id, creator_id, decision, document_sha256, supersedes) values ($1, 'C2_release_approval', $2, $3, 'given', $4, $5)", [u(4), P1, CREATOR, OTHER, u(2)]);
    await db.query("update public.products set release_sha256 = $2, release_path = $3 where id = $1", [P1, OTHER, addressOf(OTHER)]);
    const { rows } = await db.query<{ release_sha256: string }>("select release_sha256 from public.audit_launch_events order by id");
    expect(rows.map((x) => x.release_sha256)).toEqual([SHA, OTHER]);
  });

  it("blocks moving a live product to a creator without the consent chain", async () => {
    await expect(db.query("update public.products set creator_id = $2 where id = $1", [P1, OTHER_CREATOR])).rejects.toThrow(/consents/);
  });

  it("leaves hash changes on a non-live product alone", async () => {
    await db.query("update public.products set release_sha256 = $2 where id = $1", [P2, OTHER]);
    expect(await auditCount()).toBe(1);
  });
});

describe("audit_launch_events integrity", () => {
  beforeEach(async () => {
    await load(allGiven());
    await db.query("update public.products set checkout_mode = 'live' where id = $1", [P1]);
  });

  it.each(["update public.audit_launch_events set release_sha256 = 'x'", "delete from public.audit_launch_events", "truncate public.audit_launch_events"])(
    "is append-only: %s is blocked",
    async (sql) => {
      await expect(db.exec(sql)).rejects.toThrow(/append-only/);
    },
  );

  it("denies direct inserts to service_role (only the launch trigger writes)", async () => {
    await db.exec("set role service_role;");
    try {
      await expect(
        db.query("insert into public.audit_launch_events (product_id, release_sha256, launched_by) values ($1, $2, 'forged')", [P2, SHA]),
      ).rejects.toThrow(/permission denied/);
    } finally {
      await db.exec("reset role;");
    }
  });
});

describe("SQL launch_block_reason ≡ TS assertLaunchConsents (creator_terms pairwise)", () => {
  const MODEL_PATH = join(__dirname, "../../../../docs/testing/pairwise/launch_gate.model.txt");
  const ROWS_PATH = join(__dirname, "../../../../docs/testing/pairwise/launch_gate.rows.tsv");
  const ROWS_TSV = readFileSync(ROWS_PATH, "utf8");
  type TermsCase = "missing" | "zero" | "mid" | "max" | "future_only";
  const TERMS_ROWS = ROWS_TSV.trim()
    .split(/\r?\n/)
    .slice(1)
    .map((line) => {
      const [house, terms] = line.split("\t");
      return { house: house as "yes" | "no", terms: terms as TermsCase };
    });

  const HOUSE_ID = u(910);
  const termsForCase = (creatorId: string, termsCase: TermsCase): CreatorTermsFixtureRow[] => {
    if (termsCase === "missing") return [];
    if (termsCase === "future_only") {
      const value = creatorId === HOUSE_ID ? TERM_BY_OWNER.house : TERM_BY_OWNER.creator;
      return [creatorTermsRow(creatorId, P1, value, "2999-01-01T00:00:00Z")];
    }
    return [creatorTermsRow(creatorId, P1, TERMS_VALUES[termsCase])];
  };

  const expectedReason = (house: "yes" | "no", termsCase: TermsCase): string | null => {
    if (termsCase === "missing" || termsCase === "future_only") return "creator terms missing";
    if (house === "yes" && termsCase !== "zero") return "creator terms do not match the owner type";
    if (house === "no" && termsCase === "zero") return "creator terms do not match the owner type";
    return null;
  };

  const makeFetch = (
    ownerId: string,
    isHouse: boolean,
    terms: CreatorTermsFixtureRow[],
    consents: Row[],
  ): typeof fetch => {
    const ok = (body: unknown) => {
      const n = Array.isArray(body) ? body.length : 0;
      return new Response(JSON.stringify(body), { status: 200, headers: { "content-range": n ? `0-${n - 1}/${n}` : "*/0" } });
    };
    return (async (url: string) => {
      const parsed = new URL(String(url));
      if (parsed.pathname.endsWith("/rest/v1/sale_contacts")) return ok([]);
      if (parsed.pathname.endsWith("/rest/v1/products")) return ok([{ id: P1, creator_id: ownerId, release_sha256: SHA }]);
      if (parsed.pathname.endsWith("/rest/v1/creators")) return ok([{ is_house: isHouse }]);
      if (parsed.pathname.endsWith("/rest/v1/house_release_pins")) return ok(isHouse ? [{ sha256: SHA }] : []);
      if (parsed.pathname.endsWith("/rest/v1/consents")) {
        return ok(consents.map((c) => ({ ...c, signed_at: "2026-10-01T00:00:00Z" })));
      }
      if (parsed.pathname.endsWith("/rest/v1/rpc/revenue_agreement_state")) {
        // The real function answers, so both gates are compared on the same rule, not on a copy of it.
        const { rows } = await db.query<{ state: string }>("select public.revenue_agreement_state($1, $2) as state", [
          parsed.searchParams.get("p_creator_id"), parsed.searchParams.get("p_product_id"),
        ]);
        return new Response(JSON.stringify(rows[0].state), { status: 200 });
      }
      if (parsed.pathname.endsWith("/rest/v1/creator_terms")) {
        const lte = parsed.searchParams.get("effective_from")?.replace(/^lte\./, "");
        const creatorEq = parsed.searchParams.get("creator_id")?.replace(/^eq\./, "");
        const productEq = parsed.searchParams.get("product_id")?.replace(/^eq\./, "");
        let filtered = terms.filter((t) => {
          if (creatorEq && t.creator_id !== creatorEq) return false;
          if (productEq && t.product_id !== productEq) return false;
          if (lte && Date.parse(t.effective_from) > Date.parse(lte)) return false;
          return true;
        });
        if (parsed.searchParams.get("order") === "effective_from.desc") {
          filtered = [...filtered].sort((a, b) => Date.parse(b.effective_from) - Date.parse(a.effective_from));
        }
        const limit = parsed.searchParams.get("limit");
        if (limit) filtered = filtered.slice(0, Number(limit));
        return ok(filtered);
      }
      throw new Error(`unexpected lookup ${url}`);
    }) as unknown as typeof fetch;
  };

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("saved launch_gate rows file matches live PICT output (10 rows)", () => {
    const liveOut = execFileSync("/usr/local/bin/pict", [MODEL_PATH], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    expect(liveOut.trim()).toBe(ROWS_TSV.trim());
    expect(TERMS_ROWS).toHaveLength(10);
  });

  it.each(TERMS_ROWS)("house=$house terms=$terms agrees between SQL and TS", async ({ house, terms: termsCase }) => {
    vi.stubEnv("SUPABASE_URL", "https://db.invalid");
    vi.stubEnv("SUPABASE_SECRET_KEY", "test");
    const isHouse = house === "yes";
    const owner = isHouse ? HOUSE_ID : CREATOR;
    const terms = termsForCase(owner, termsCase);
    const consents = isHouse ? [] : allGiven();
    // The creator signed the share the case books. A share of 0 cannot be signed, so 0 stands against a signed 50.
    const signedShare = termsCase === "max" ? TERMS_VALUES.max : TERMS_VALUES.mid;

    await load(consents, SHA, "gated", { ...LIVE, creator_split_pct: signedShare });
    await dropTerms();
    if (isHouse) {
      await db.query("insert into public.creators (id, handle, display_name, is_house) values ($1, 'house_pw', 'ExpanPress', true)", [HOUSE_ID]);
      await db.query("update public.products set creator_id = $2 where id = $1", [P1, HOUSE_ID]);
      await db.query("insert into public.house_release_pins (product_id, sha256) values ($1, $2)", [P1, SHA]);
    }
    await insertAsBeforeTheRule(terms);

    const { rows: sqlRows } = await db.query<{ reason: string | null }>(
      "select public.launch_block_reason($1, $2, $3) as reason",
      [P1, owner, SHA],
    );
    const sqlReason = sqlRows[0].reason;
    // Both gates ask for the signed agreement first, so for a creator a booked 0 already differs from the signed share.
    const want = !isHouse && termsCase === "zero" ? AGREEMENT_REFUSAL.otherShare : expectedReason(house, termsCase);

    expect(sqlReason).toBe(want);
    if (want === null) {
      await expect(assertLaunchConsents(P1, makeFetch(owner, isHouse, terms, consents))).resolves.toBeUndefined();
    } else {
      await expect(assertLaunchConsents(P1, makeFetch(owner, isHouse, terms, consents))).rejects.toThrow(`launch blocked: ${P1}: ${want}`);
    }
  });

  // Deliberate difference from SQL launch_block_reason (ADR 0100 (private register)): TS also enforces creator_terms_lead_minutes.
  it("deliberate difference: TS refuses terms started within creator_terms_lead_minutes while SQL allows them", async () => {
    vi.stubEnv("SUPABASE_URL", "https://db.invalid");
    vi.stubEnv("SUPABASE_SECRET_KEY", "test");
    const consents = allGiven();
    const recent = new Date(Date.now() - (GLOBAL.payments.creator_terms_lead_minutes - 1) * 60_000).toISOString();
    const terms = [creatorTermsRow(CREATOR, P1, TERM_BY_OWNER.creator, recent)];

    await load(consents, SHA, "gated");
    await dropTerms();
    await insertCreatorTerms(db, { creatorId: CREATOR, productId: P1, effectiveFrom: recent, value: TERM_BY_OWNER.creator });

    const { rows: sqlRows } = await db.query<{ reason: string | null }>(
      "select public.launch_block_reason($1, $2, $3) as reason",
      [P1, CREATOR, SHA],
    );
    expect(sqlRows[0].reason).toBeNull();
    await expect(assertLaunchConsents(P1, makeFetch(CREATOR, false, terms, consents))).rejects.toThrow(
      `launch blocked: ${P1}: creator terms started too recently`,
    );
  });

  const { testMode: TEST_MODE, noEnvelope: NO_ENVELOPE, noShare: NO_SHARE, otherPdf: OTHER_PDF, otherShare: OTHER_SHARE } = AGREEMENT_REFUSAL;
  it.each([
    ["a live envelope", LIVE, null, null],
    ["a test envelope", { ...LIVE, provider_mode: "test" }, null, TEST_MODE],
    ["a test envelope with test agreements switched off in the row", { ...LIVE, provider_mode: "test" }, false, TEST_MODE],
    ["a test envelope with test agreements switched on", { ...LIVE, provider_mode: "test" }, true, null],
    ["an envelope without a share", { ...LIVE, creator_split_pct: null }, null, NO_SHARE],
    ["an envelope without a SHA-256", { ...LIVE, document_sha256: null }, null, NO_SHARE],
    ["a PDF that was replaced since", { ...LIVE, document_sha256: "e".repeat(64) }, null, OTHER_PDF],
    ["a higher share than the one booked", { ...LIVE, creator_split_pct: "50.01" }, null, OTHER_SHARE],
    ["a lower share than the one booked", { ...LIVE, creator_split_pct: "40.00" }, null, OTHER_SHARE],
    ["a test envelope with another share and test agreements switched off", { ...LIVE, provider_mode: "test", creator_split_pct: "40.00" }, null, OTHER_SHARE],
    ["a test envelope with another share", { ...LIVE, provider_mode: "test", creator_split_pct: "40.00" }, true, OTHER_SHARE],
    ["no envelope", null, null, NO_ENVELOPE],
    ["no envelope with test agreements switched on", null, true, NO_ENVELOPE],
    ["another envelope", { ...LIVE, envelope_id: "env_2" }, null, NO_ENVELOPE],
    ["the envelope of another book", { ...LIVE, product_id: P2 }, null, NO_ENVELOPE],
    ["the envelope of another signer", { ...LIVE, signer_id: OTHER_SIGNER }, null, NO_ENVELOPE],
    ["the envelope of another consent kind", { ...LIVE, kind: KINDS[1] }, null, NO_ENVELOPE],
  ] as const)("C3 on %s: both gates agree, and so does going live", async (_case, envelope, acceptTest, want) => {
    vi.stubEnv("SUPABASE_URL", "https://db.invalid");
    vi.stubEnv("SUPABASE_SECRET_KEY", "test");
    await load(allGiven(), SHA, "gated", envelope);
    if (acceptTest !== null) await db.query("insert into public.launch_gate_settings (accept_test_agreements, reason) values ($1, 'test database')", [acceptTest]);
    const { rows } = await db.query<{ reason: string | null }>("select public.launch_block_reason($1, $2, $3) as reason", [P1, CREATOR, SHA]);
    expect(rows[0].reason).toBe(want);
    const operator = assertLaunchConsents(P1, makeFetch(CREATOR, false, [creatorTermsRow(CREATOR, P1, TERM_BY_OWNER.creator)], allGiven()));
    const goLive = db.query("update public.products set checkout_mode = 'live' where id = $1", [P1]);
    if (want === null) {
      await expect(operator).resolves.toBeUndefined();
      await expect(goLive).resolves.toBeDefined();
    } else {
      await expect(operator).rejects.toThrow(`launch blocked: ${P1}: ${want}`);
      await expect(goLive).rejects.toThrow(want);
    }
  });

  it("judges only the agreement in force: a live one replaced by a test one no longer counts", async () => {
    await load(allGiven());
    await addEnvelope({ ...LIVE, envelope_id: "env_2", provider_mode: "test" });
    await db.query(
      "insert into public.consents (id, kind, product_id, creator_id, decision, supersedes, external_ref, signed_by) values ($1, 'C3_revenue_split', $2, $3, 'given', $4, 'env_2', $5)",
      [u(9), P1, CREATOR, u(3), SIGNER],
    );
    const { rows } = await db.query<{ state: string }>("select public.revenue_agreement_state($1, $2) as state", [CREATOR, P1]);
    expect(rows[0].state).toBe(TEST_MODE);
  });

  it("refuses the signed PDF when another share is recorded for it since", async () => {
    await load(allGiven());
    await db.query("update public.product_agreements set creator_split_pct = 40 where product_id = $1", [P1]);
    const { rows } = await db.query<{ state: string }>("select public.revenue_agreement_state($1, $2) as state", [CREATOR, P1]);
    expect(rows[0].state).toBe(OTHER_PDF);
  });

  it("writes a share only where it can see a signature made a moment ago", async () => {
    await load(allGiven());
    await db.exec("begin isolation level repeatable read");
    await expect(insertCreatorTerms(db, { creatorId: CREATOR, productId: P1, effectiveFrom: "2026-06-01T00:00:00Z", value: TERM_BY_OWNER.creator })).rejects.toThrow("requires READ COMMITTED");
    await db.exec("rollback");
  });

  it("holds the lock of submit_consent until the share is written", async () => {
    await load(allGiven());
    await db.exec("begin");
    await insertCreatorTerms(db, { creatorId: CREATOR, productId: P1, effectiveFrom: "2026-06-01T00:00:00Z", value: TERM_BY_OWNER.creator });
    const { rows } = await db.query<{ held: number }>(
      "select count(*)::int as held from pg_locks where locktype = 'advisory' and ((classid::bigint << 32) | objid::bigint) = hashtextextended($1 || ':C3_revenue_split', 0)", [P1]);
    await db.exec("rollback");
    expect(rows[0].held).toBe(1);
  });

  it("refuses an agreement when none is recorded for the book", async () => {
    await load(allGiven());
    await db.query("delete from public.product_agreements where product_id = $1", [P1]);
    const { rows } = await db.query<{ state: string }>("select public.revenue_agreement_state($1, $2) as state", [CREATOR, P1]);
    expect(rows[0].state).toBe(OTHER_PDF);
  });

  // A sale is booked with the share in force when it is paid, so another share must not get in after the checkout has asked.
  it.each([["now", "2026-06-01T00:00:00Z"], ["in the future", "2999-01-01T00:00:00Z"]])("takes no share other than the signed one, from %s", async (_when, effectiveFrom) => {
    await load(allGiven());
    const write = (value: string) => insertCreatorTerms(db, { creatorId: CREATOR, productId: P1, effectiveFrom, value });
    await expect(write("40.00")).rejects.toThrow("the share is not the one in the signed agreement of this book");
    await expect(write(TERM_BY_OWNER.creator)).resolves.not.toThrow();
    await expect(db.query("update public.creator_terms set creator_split_pct = 40 where product_id = $1", [P1])).rejects.toThrow("not the one in the signed agreement");
  });

  // Without the signed share an older one would count again.
  it.each([
    ["deleted", "delete from public.creator_terms where product_id = $1"],
    ["moved to another book", `update public.creator_terms set product_id = '${P2}', effective_from = '2025-01-01T00:00:00Z' where product_id = $1`],
    ["moved to another creator", `update public.creator_terms set creator_id = '${OTHER_CREATOR}' where product_id = $1`],
    ["moved to another date", "update public.creator_terms set effective_from = '2999-01-01T00:00:00Z' where product_id = $1"],
  ])("keeps the share of a signed book: it is not %s", async (_case, change) => {
    await load(allGiven());
    await expect(db.query(change, [P1])).rejects.toThrow("this book has a signed agreement, so its rows stay");
    await expect(db.query(change.replace(P2, P1), [P2])).resolves.toBeDefined(); // P2 is not signed
  });

  it("lets a wrong later share be corrected in its own row", async () => {
    await load(allGiven());
    await insertAsBeforeTheRule([creatorTermsRow(CREATOR, P1, "40.00", "2999-01-01T00:00:00Z")]);
    await db.query("update public.creator_terms set creator_split_pct = $2 where product_id = $1", [P1, TERM_BY_OWNER.creator]);
    const { rows } = await db.query<{ state: string }>("select public.revenue_agreement_state($1, $2) as state", [CREATOR, P1]);
    expect(rows[0].state).toBe("accepted");
  });

  it("takes only the envelope of the provider that signed", async () => {
    await load(allGiven());
    await db.query("insert into public.esign_envelopes (provider, envelope_id, kind, product_id, signer_id, text_version, provider_mode, creator_split_pct, document_sha256) values ('other', $1, $2, $3, $4, 'v1.1', 'live', 50, $5)", [ENVELOPE, KINDS[2], P1, SIGNER, PDF_SHA]);
    const { rows } = await db.query<{ state: string }>("select public.revenue_agreement_state($1, $2) as state", [CREATOR, P1]);
    expect(rows[0].state).toBe("accepted");
  });

  it("refuses a book whose later share, written before the creator signed, is not the signed one", async () => {
    await load(allGiven());
    const later = (value: string) => insertAsBeforeTheRule([creatorTermsRow(CREATOR, P1, value, value === "40.00" ? "2999-01-01T00:00:00Z" : "2998-01-01T00:00:00Z")]);
    const state = async () => (await db.query<{ state: string }>("select public.revenue_agreement_state($1, $2) as state", [CREATOR, P1])).rows[0].state;
    await later(TERM_BY_OWNER.creator);
    expect(await state()).toBe("accepted");
    await later("40.00");
    expect(await state()).toBe(OTHER_SHARE);
  });

  it.each([
    ["nothing is signed yet", [] as Row[], LIVE],
    ["the creator refused the agreement", [r(3, KINDS[2], "refused")], LIVE],
    ["the signed agreement has no recorded share", allGiven(), { ...LIVE, creator_split_pct: null }],
  ])("takes any share while %s", async (_case, consents, envelope) => {
    await load(consents, SHA, "gated", envelope);
    await expect(insertCreatorTerms(db, { creatorId: CREATOR, productId: P1, effectiveFrom: "2026-06-01T00:00:00Z", value: "40.00" })).resolves.not.toThrow();
  });

  it("refuses two live agreements in force at once", async () => {
    await load([...allGiven(), r(4, KINDS[2], "given")]);
    const { rows } = await db.query<{ state: string }>("select public.revenue_agreement_state($1, $2) as state", [CREATOR, P1]);
    expect(rows[0].state).toBe(NO_ENVELOPE);
  });

  it("lets service_role ask and read the switch, never set it; clients can do neither", async () => {
    const { rows } = await db.query(`select r.role,
      has_function_privilege(r.role, 'public.revenue_agreement_state(uuid, uuid)', 'execute') as ask,
      has_table_privilege(r.role, 'public.launch_gate_settings', 'select') as read,
      has_table_privilege(r.role, 'public.launch_gate_settings', 'insert, update, delete, truncate') as write
      from (values ('anon'), ('authenticated'), ('service_role')) r(role) order by 1`);
    expect(rows).toEqual([
      { role: "anon", ask: false, read: false, write: false },
      { role: "authenticated", ask: false, read: false, write: false },
      { role: "service_role", ask: true, read: true, write: false },
    ]);
  });

  it("latest effective_from <= now wins; a future row with the same share and other products/creators change nothing", async () => {
    vi.stubEnv("SUPABASE_URL", "https://db.invalid");
    vi.stubEnv("SUPABASE_SECRET_KEY", "test");
    const consents = allGiven();
    const terms = [
      // Earlier in-force row overridden by newer in-force row; a future row with the signed share changes nothing.
      creatorTermsRow(CREATOR, P1, TERM_BY_OWNER.house, "2025-01-01T00:00:00Z"),
      creatorTermsRow(CREATOR, P1, TERM_BY_OWNER.creator, "2026-01-01T00:00:00Z"),
      creatorTermsRow(CREATOR, P1, TERM_BY_OWNER.creator, "2999-01-01T00:00:00Z"),
      // Other product and other creator rows ignored.
      creatorTermsRow(OTHER_CREATOR, P1, TERM_BY_OWNER.house, "2026-06-01T00:00:00Z"),
      creatorTermsRow(CREATOR, P2, TERM_BY_OWNER.house, "2026-06-01T00:00:00Z"),
    ];

    await load(consents, SHA, "gated");
    await dropTerms();
    await insertAsBeforeTheRule(terms);

    const { rows: sqlRows } = await db.query<{ reason: string | null }>("select public.launch_block_reason($1, $2, $3) as reason", [P1, CREATOR, SHA]);
    expect(sqlRows[0].reason).toBeNull();
    await expect(assertLaunchConsents(P1, makeFetch(CREATOR, false, terms, consents))).resolves.toBeUndefined();
  });

  it("blocks a live release_sha256 change when the product has no creator_terms row", async () => {
    const OTHER = "d".repeat(64);
    await load(allGiven(), SHA, "gated");
    await db.query("update public.products set checkout_mode = 'live' where id = $1", [P1]);
    await dropTerms();
    await db.query(
      "insert into public.consents (id, kind, product_id, creator_id, decision, document_sha256, supersedes) values ($1, 'C2_release_approval', $2, $3, 'given', $4, $5)",
      [u(4), P1, CREATOR, OTHER, u(2)],
    );
    await expect(db.query("update public.products set release_sha256 = $2 where id = $1", [P1, OTHER])).rejects.toThrow(
      /creator terms missing/,
    );
  });

  it("blocks a live creator_id change when the new creator has no valid creator_terms row", async () => {
    await load(allGiven(), SHA, "gated");
    await db.query("update public.products set checkout_mode = 'live' where id = $1", [P1]);
    // Give OTHER_CREATOR valid consents for P1 so the creator_terms check is the gate that blocks.
    for (const [idx, kind] of KINDS.entries()) {
      await db.query(
        "insert into public.consents (id, kind, product_id, creator_id, decision, document_sha256, external_ref, signed_by) values ($1, $2, $3, $4, 'given', $5, $6, $7)",
        [u(800 + idx), kind, P1, OTHER_CREATOR, kind === "C2_release_approval" ? SHA : null, kind === "C3_revenue_split" ? ENVELOPE : null, SIGNER],
      );
    }
    await expect(db.query("update public.products set creator_id = $2 where id = $1", [P1, OTHER_CREATOR])).rejects.toThrow(
      /creator terms missing/,
    );
  });
});
