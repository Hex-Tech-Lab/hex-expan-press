// Verification suite for Option A (single buyer email per sale/send_kind enforced by
// public.delivery_sends) + Option B (monotonic Redis INCR fencing token across webhook_core,
// delivery, and ledger). Runs in-memory PGlite with the real SQL migration and mocks Redis
// and email — zero network calls, zero .env, zero external DB/Resend/Upstash writes.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdtempSync, readFileSync as readFsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspect } from "node:util";
import { PGlite } from "@electric-sql/pglite";
import { describe, it, expect, beforeAll, beforeEach, afterEach, onTestFinished, vi } from "vitest";

const redisState = vi.hoisted(() => ({
  nowMs: 1_700_000_000_000,
  locks: new Map<string, { value: string; expiresAtMs: number }>(),
  counters: new Map<string, number>(),
  ttls: new Map<string, number>(),
}));

vi.mock("../../src/infrastructure/redis/redis.client.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/infrastructure/redis/redis.client.ts")>()),
  expanRedis: {
    get: async (key: string) => {
      const entry = redisState.locks.get(key);
      if (!entry) return null;
      if (entry.expiresAtMs <= redisState.nowMs) {
        redisState.locks.delete(key);
        return null;
      }
      return entry.value;
    },
    setnx: async (key: string, value: string | number, exSeconds?: number) => {
      const cur = redisState.locks.get(key);
      if (cur && cur.expiresAtMs > redisState.nowMs) return 0;
      const ttlMs = (exSeconds ?? 300) * 1000;
      redisState.locks.set(key, { value: String(value), expiresAtMs: redisState.nowMs + ttlMs });
      return 1;
    },
    incr: async (key: string) => {
      const next = (redisState.counters.get(key) ?? 0) + 1;
      redisState.counters.set(key, next);
      return next;
    },
    expire: async (key: string, exSeconds: number) => {
      redisState.ttls.set(key, exSeconds);
      return 1;
    },
    compareAndDel: async (key: string, expected: string) => {
      const cur = redisState.locks.get(key);
      if (!cur || cur.expiresAtMs <= redisState.nowMs) {
        redisState.locks.delete(key);
        return 0;
      }
      if (cur.value !== expected) return 0;
      redisState.locks.delete(key);
      return 1;
    },
  },
}));

const pgliteRef = vi.hoisted(() => ({
  db: null as PGlite | null,
  queue: Promise.resolve() as Promise<unknown>,
}));

/** Minimal in-process PostgREST adapter backed by real PGlite for orders, delivery_sends, download_events, products, audit_log. */
function makePgliteSupabaseClient(pg: PGlite) {
  const runSerialized = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = pgliteRef.queue.then(fn, fn);
    pgliteRef.queue = next.catch(() => undefined);
    return next;
  };
  const serializeRow = (row: Record<string, unknown>): Record<string, unknown> =>
    Object.fromEntries(
      Object.entries(row).map(([k, v]) => [k, v instanceof Date ? v.toISOString() : v]),
    );
  const quoteCol = (col: string): string => {
    if (col.includes("->>")) {
      const [jsonCol, key] = col.split("->>");
      return `(${jsonCol}->>'${key.replace(/'/g, "''")}')`;
    }
    return `"${col.replace(/"/g, "")}"`;
  };

  const buildWhere = (filters: Array<{ op: "eq" | "neq" | "in" | "lte" | "gt" | "is"; col: string; val: unknown }>, startIdx = 1) => {
    const clauses: string[] = [];
    const params: unknown[] = [];
    for (const f of filters) {
      const expr = quoteCol(f.col);
      if (f.op === "is" && f.val === null) {
        clauses.push(`${expr} is null`);
      } else if (f.op === "in") {
        clauses.push(`${expr} = any($${startIdx + params.length})`);
        params.push(f.val);
      } else if (f.op === "neq") {
        clauses.push(`${expr} <> $${startIdx + params.length}`);
        params.push(f.val);
      } else if (f.op === "lte") {
        clauses.push(`${expr} <= $${startIdx + params.length}`);
        params.push(f.val);
      } else if (f.op === "gt") {
        clauses.push(`${expr} > $${startIdx + params.length}`);
        params.push(f.val);
      } else {
        clauses.push(`${expr} = $${startIdx + params.length}`);
        params.push(f.val);
      }
    }
    return { sql: clauses.length ? `where ${clauses.join(" and ")}` : "", params };
  };

  return {
    from(table: string) {
      const qTable = `public."${table.replace(/"/g, "")}"`;
      let mode: "select" | "insert" | "upsert" | "update" | "delete" = "select";
      let selectCols = "*";
      let returningCols: string | null = null;
      let payload: Record<string, unknown> | null = null;
      let upsertOpts: { onConflict?: string; ignoreDuplicates?: boolean } | undefined;
      const filters: Array<{ op: "eq" | "neq" | "in" | "lte" | "gt" | "is"; col: string; val: unknown }> = [];
      let orderSql = "";
      let limitSql = "";
      let wantMaybeSingle = false;
      let aborter: AbortSignal | undefined;

      const exec = async (): Promise<{ data: unknown; error: { code?: string; message: string } | null }> => {
        return runSerialized(async () => {
        if (aborter?.aborted) return { data: null, error: { message: "AbortError: the request was cut off" } };
        try {
          if (mode === "insert") {
            const cols = Object.keys(payload!);
            const vals = Object.values(payload!);
            const placeholders = vals.map((_, i) => `$${i + 1}`).join(", ");
            const ret = returningCols ? ` returning ${returningCols}` : "";
            const res = await pg.query(
              `insert into ${qTable} (${cols.map(quoteCol).join(", ")}) values (${placeholders})${ret}`,
              vals,
            );
            return { data: returningCols ? (res.rows as Record<string, unknown>[]).map(serializeRow) : null, error: null };
          }
          if (mode === "upsert") {
            const cols = Object.keys(payload!);
            const vals = Object.values(payload!);
            const placeholders = vals.map((_, i) => `$${i + 1}`).join(", ");
            const conflictCols = (upsertOpts?.onConflict ?? "")
              .split(",")
              .map((s) => quoteCol(s.trim()))
              .join(", ");
            const conflictClause = upsertOpts?.ignoreDuplicates
              ? `on conflict (${conflictCols}) do nothing`
              : `on conflict (${conflictCols}) do update set ${cols.map((c) => `${quoteCol(c)} = excluded.${quoteCol(c)}`).join(", ")}`;
            const ret = returningCols ? ` returning ${returningCols}` : "";
            const res = await pg.query(
              `insert into ${qTable} (${cols.map(quoteCol).join(", ")}) values (${placeholders}) ${conflictClause}${ret}`,
              vals,
            );
            return { data: returningCols ? (res.rows as Record<string, unknown>[]).map(serializeRow) : null, error: null };
          }
          if (mode === "update") {
            const cols = Object.keys(payload!);
            const vals = Object.values(payload!);
            const setSql = cols.map((c, i) => `${quoteCol(c)} = $${i + 1}`).join(", ");
            const where = buildWhere(filters, vals.length + 1);
            const ret = returningCols ? ` returning ${returningCols}` : "";
            const res = await pg.query(
              `update ${qTable} set ${setSql} ${where.sql}${ret}`,
              [...vals, ...where.params],
            );
            return { data: returningCols ? (res.rows as Record<string, unknown>[]).map(serializeRow) : null, error: null };
          }
          if (mode === "delete") {
            const where = buildWhere(filters, 1);
            await pg.query(`delete from ${qTable} ${where.sql}`, where.params);
            return { data: null, error: null };
          }
          const where = buildWhere(filters, 1);
          const colsSql = selectCols === "*" ? "*" : selectCols.split(",").map((c) => quoteCol(c.trim())).join(", ");
          const res = await pg.query(
            `select ${colsSql} from ${qTable} ${where.sql}${orderSql}${limitSql}`,
            where.params,
          );
          const rows = (res.rows as Record<string, unknown>[]).map(serializeRow);
          if (wantMaybeSingle) {
            return { data: rows[0] ?? null, error: null };
          }
          return { data: rows, error: null };
        } catch (err) {
          const pgErr = err as { code?: string; message?: string };
          return { data: null, error: { code: pgErr.code, message: pgErr.message ?? String(err) } };
        }
        });
      };

      const chain = {
        select(cols = "*") {
          if (mode === "select") selectCols = cols;
          else returningCols = cols;
          return chain;
        },
        insert(row: Record<string, unknown>) {
          mode = "insert";
          payload = row;
          return chain;
        },
        upsert(row: Record<string, unknown>, opts?: { onConflict?: string; ignoreDuplicates?: boolean }) {
          mode = "upsert";
          payload = row;
          upsertOpts = opts;
          return chain;
        },
        update(row: Record<string, unknown>) {
          mode = "update";
          payload = row;
          return chain;
        },
        delete() {
          mode = "delete";
          return chain;
        },
        eq(col: string, val: unknown) {
          filters.push({ op: "eq", col, val });
          return chain;
        },
        neq(col: string, val: unknown) {
          filters.push({ op: "neq", col, val });
          return chain;
        },
        in(col: string, val: unknown[]) {
          filters.push({ op: "in", col, val });
          return chain;
        },
        abortSignal(signal?: AbortSignal) {
          aborter = signal;
          return chain;
        },
        lte(col: string, val: unknown) {
          filters.push({ op: "lte", col, val });
          return chain;
        },
        gt(col: string, val: unknown) {
          filters.push({ op: "gt", col, val });
          return chain;
        },
        is(col: string, val: unknown) {
          filters.push({ op: "is", col, val });
          return chain;
        },
        order(col: string, opts?: { ascending?: boolean }) {
          orderSql = ` order by ${quoteCol(col)} ${opts?.ascending === false ? "desc" : "asc"}`;
          return chain;
        },
        limit(n: number) {
          limitSql = ` limit ${Number(n)}`;
          return chain;
        },
        maybeSingle() {
          wantMaybeSingle = true;
          return exec();
        },
        then(onFulfilled: (v: unknown) => unknown, onRejected?: (e: unknown) => unknown) {
          return exec().then(onFulfilled, onRejected);
        },
      };
      return chain;
    },
  };
}

// The ledger takes the path of its local file once, when it is loaded. This suite deletes that file, so it has one of its own.
const ownSalesFile = vi.hoisted(() => `${process.env.TMPDIR ?? "/tmp"}/guard-test-sales-${process.pid}.jsonl`);
vi.mock("../src/settings_registry.ts", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/settings_registry.ts")>();
  return { ...real, GLOBAL: { ...real.GLOBAL, paths: { ...real.GLOBAL.paths, sales_ledger: ownSalesFile } } };
});

vi.mock("../src/fault_reporter.ts", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/fault_reporter.ts")>();
  return { ...real, reportPaymentFault: vi.fn(real.reportPaymentFault) };
});

vi.mock("@supabase/supabase-js", () => ({
  createClient: () => {
    if (!pgliteRef.db) throw new Error("PGlite not initialized");
    return makePgliteSupabaseClient(pgliteRef.db);
  },
}));

import { reportPaymentFault } from "../src/fault_reporter.ts";
import { withIdempotencyLock } from "../src/webhook_core.ts";
import { deliverSale, deliverSaleForWebhook, productionDeps, resetLastGenerationForTest, StaleFenceError } from "../src/delivery.ts";
import { bookMarkedRefund, bookMissedRefunds } from "../src/refund_booking.ts";
import { applyRecordedRefunds, revokeDownloadLinks } from "../src/link_revocation.ts";
import { listStuckDeliveryClaims } from "../src/delivery_sends_store.ts";
import { appendSale, appendRefund, type SaleRecord } from "../src/ledger.ts";
import { markSaleRefunded } from "../src/refund_mark.ts";
import { recordRefund } from "../../scripts/ops/record_refund.ts";
import { EmailSendError } from "../src/email.ts";
import { GLOBAL } from "../src/settings_registry.ts";

const PRODUCT_ID = "11111111-1111-4111-8111-111111111111";

const BASE_MIGRATIONS = `
  create role anon;
  create role authenticated;
  create role service_role;
  create table public.products (
    id uuid primary key,
    store_product_id text,
    paddle_product_id text,
    title text,
    release_path text
  );
  create table public.audit_log (
    id bigint generated always as identity primary key,
    at timestamptz not null default now(),
    actor uuid,
    creator_id uuid,
    event text not null,
    details jsonb not null default '{}'::jsonb
  );
`;

const AUDIT_KEY_SQL = readFileSync(join(import.meta.dirname, "../../supabase/migrations/20261004001000_audit_log_idempotency.sql"), "utf8")
  .replace(/notify pgrst[\s\S]*?;/gi, "");
const ORDERS_SQL = readFileSync(join(import.meta.dirname, "../../supabase/migrations/20260927000200_orders_ledger.sql"), "utf8")
  .replace(/create policy[\s\S]*?;\n/gi, "") // omit auth.uid()/creator_users policies not needed for service_role PGlite test
  .replace(/notify pgrst[\s\S]*?;/gi, "");
const ORDERS_REV_SQL = readFileSync(join(import.meta.dirname, "../../supabase/migrations/20261003000200_orders_refund_reversal.sql"), "utf8")
  .replace(/notify pgrst[\s\S]*?;/gi, "");
const ORDERS_ADJ_SQL = readFileSync(join(import.meta.dirname, "../../supabase/migrations/20261004000000_orders_provider_adjustment_id.sql"), "utf8")
  .replace(/notify pgrst[\s\S]*?;/gi, "");
const ORDERS_ADJ2_SQL = readFileSync(join(import.meta.dirname, "../../supabase/migrations/20261004000100_orders_adjustment_id_per_event.sql"), "utf8")
  .replace(/notify pgrst[\s\S]*?;/gi, "");
const ORDERS_CONSENT_SQL = readFileSync(join(import.meta.dirname, "../../supabase/migrations/20261119120000_orders_buyer_email_consent.sql"), "utf8");
const DL_EVENTS_SQL = readFileSync(join(import.meta.dirname, "../../supabase/migrations/20261015120000_download_events.sql"), "utf8")
  .replace(/insert into storage\.buckets[\s\S]*?;/gi, "");
const DL_GEN_SQL = readFileSync(join(import.meta.dirname, "../../supabase/migrations/20261019180000_download_events_generation_key.sql"), "utf8");
const DL_SEQ_SQL = readFileSync(join(import.meta.dirname, "../../supabase/migrations/20261020090000_download_events_generation_seq.sql"), "utf8");
const GUARD_MIGRATION_SQL = readFileSync(join(import.meta.dirname, "../../supabase/migrations/20261116170055_delivery_single_send_guard.sql"), "utf8")
  .replace(/notify pgrst[\s\S]*?;/gi, "");
const CLAIM_LINK_MIGRATION_SQL = readFileSync(join(import.meta.dirname, "../../supabase/migrations/20261118120000_delivery_claim_link.sql"), "utf8")
  .replace(/notify pgrst[\s\S]*?;/gi, "");

const CLAIM_INDEX_SQL = readFileSync(join(import.meta.dirname, "../../supabase/migrations/20261118120100_delivery_claim_link_index_concurrently.sql"), "utf8");

let pg: PGlite;
let tmpDir: string;

beforeAll(async () => {
  pg = new PGlite();
  await pg.exec(BASE_MIGRATIONS);
  await pg.exec(AUDIT_KEY_SQL);
  await pg.exec(ORDERS_SQL);
  await pg.exec(ORDERS_REV_SQL);
  await pg.exec(ORDERS_ADJ_SQL);
  await pg.exec(ORDERS_ADJ2_SQL);
  await pg.exec(ORDERS_CONSENT_SQL);
  await pg.exec(DL_EVENTS_SQL);
  await pg.exec(DL_GEN_SQL);
  await pg.exec(DL_SEQ_SQL);
  // Run the new migration TWICE to verify full idempotency.
  await pg.exec(GUARD_MIGRATION_SQL);
  await pg.exec(GUARD_MIGRATION_SQL);
  await pg.exec(CLAIM_LINK_MIGRATION_SQL);
  await pg.exec(CLAIM_LINK_MIGRATION_SQL);
  await pg.exec(CLAIM_INDEX_SQL);
  await pg.exec(CLAIM_INDEX_SQL);
  // Warm dynamic import so Vitest's vi.mock resolver does not race on the first concurrent import.
  await import("@supabase/supabase-js");
  pgliteRef.db = pg;
});

beforeEach(async () => {
  tmpDir = mkdtempSync(join(tmpdir(), "guard-test-"));
  resetLastGenerationForTest(0);
  redisState.nowMs = 1_700_000_000_000;
  redisState.locks.clear();
  redisState.counters.clear();
  redisState.ttls.clear();
  await pg.exec(`
    delete from public.delivery_sends;
    delete from public.download_events;
    delete from public.orders;
    delete from public.audit_log;
    delete from public.products;
  `);
  await pg.query(
    "insert into public.products (id, store_product_id, title, release_path) values ($1, $2, $3, $4)",
    [PRODUCT_ID, "alias-1", "Playbook", "releases/playbook.pdf"],
  );
  vi.stubEnv("SUPABASE_URL", "https://pglite.unit.test");
  vi.stubEnv("SUPABASE_SECRET_KEY", "unit-test-secret");
  vi.stubEnv("UPSTASH_REDIS_REST_URL", "https://redis.unit.test");
  vi.stubEnv("UPSTASH_REDIS_REST_TOKEN", "unit-test-token");
});

afterEach(() => {
  rmSync(tmpDir, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

function makeDeps(sendEmail: ReturnType<typeof vi.fn>, createShortLink?: ReturnType<typeof vi.fn>, timeoutMs?: number) {
  return {
    ...productionDeps(),
    linkKey: Buffer.alloc(32, 7),
    sendEmail: sendEmail as unknown as (input: { to: string; subject: string; html: string; text: string; replyTo?: string }) => Promise<unknown>,
    createShortLink: (createShortLink ?? vi.fn(async (u: string) => `https://go.expanpress.com/x?to=${encodeURIComponent(u)}`)) as unknown as (u: string) => Promise<string>,
    timeoutMs,
  };
}

describe("Option A + Option B single-send guard & fencing tokens (cases a-d + SQL invariants)", () => {
  // These cases create claims with the database clock (now()). Claims created now must count as post-change, so the cutover is
  // moved before them for this block only. The legacy cases below set their own pre-change created_at.
  let savedSince: string;
  beforeEach(() => {
    savedSince = GLOBAL.delivery.stored_message_since;
    GLOBAL.delivery.stored_message_since = "2000-01-01T00:00:00.000Z";
  });
  afterEach(() => {
    GLOBAL.delivery.stored_message_since = savedSince;
  });

  it("migration invariants: RLS enabled, no policies, anon/authenticated revoked, functions search_path empty", async () => {
    const rls = await pg.query<{ relrowsecurity: boolean }>(
      "select relrowsecurity from pg_catalog.pg_class where relname = 'delivery_sends' and relnamespace = 'public'::regnamespace",
    );
    expect(rls.rows[0]?.relrowsecurity).toBe(true);

    const policies = await pg.query<{ count: string }>(
      "select count(*)::text as count from pg_catalog.pg_policies where schemaname = 'public' and tablename = 'delivery_sends'",
    );
    expect(Number(policies.rows[0]?.count)).toBe(0);

    for (const role of ["anon", "authenticated"]) {
      for (const priv of ["SELECT", "INSERT", "UPDATE", "DELETE"]) {
        const res = await pg.query<{ ok: boolean }>(
          "select has_table_privilege($1, 'public.delivery_sends', $2) as ok",
          [role, priv],
        );
        expect(res.rows[0]?.ok).toBe(false);
      }
    }

    const funcs = await pg.query<{ proname: string; proconfig: string[] | null }>(
      "select proname, proconfig from pg_catalog.pg_proc where pronamespace = 'public'::regnamespace and proname in ('delivery_sends_fence_guard', 'orders_fence_guard')",
    );
    expect(funcs.rows).toHaveLength(2);
    for (const f of funcs.rows) {
      expect(f.proconfig).toContain('search_path=""');
    }
  });

  it("the claim-link index comes from its own CONCURRENTLY migration with no transaction control; the claim-link migration builds none", async () => {
    const stripLineComments = (sql: string): string => sql.replace(/--[^\n]*/g, "");
    expect(stripLineComments(CLAIM_LINK_MIGRATION_SQL)).not.toMatch(/create\s+(unique\s+)?index/i);
    const indexSql = stripLineComments(CLAIM_INDEX_SQL);
    expect(indexSql).toMatch(/create index concurrently if not exists delivery_sends_claimed_created_idx/i);
    expect(indexSql).not.toMatch(/\b(begin|commit|rollback)\b/i);
    const { rows } = await pg.query("select indexname from pg_indexes where schemaname = 'public' and indexname = 'delivery_sends_claimed_created_idx'");
    expect(rows).toHaveLength(1);
  });

  it("case (a): two concurrent claims for the same sale and event produce one distinct email and one link", async () => {
    // Stands in for the mail provider, which delivers one email per idempotency key. The delay keeps both workers in flight, so
    // the result does not depend on which one happens to be faster.
    const inbox = new Map<string, unknown>();
    const sendEmail = vi.fn(async (input: unknown) => {
      await new Promise((resolve) => setTimeout(resolve, 25));
      const { idempotencyKey } = input as { idempotencyKey: string };
      if (!inbox.has(idempotencyKey)) inbox.set(idempotencyKey, input);
      return { id: "email-1" };
    });
    const deps = makeDeps(sendEmail);
    const sale = { provider: "paddle", saleId: "sale-a-1", productAlias: "alias-1", buyerEmail: "buyer@example.com" };

    // The losing worker either finds the receipt already confirmed (duplicate: the re-check right before a resend sees the
    // winner's receipt, and nothing is sent), resends the stored message (identical payload and key), or loses the store race
    // and answers 503. Either way no second distinct email is sent.
    const settled = await Promise.allSettled([
      deliverSale(sale, deps),
      deliverSale(sale, deps),
    ]);
    const fulfilled = settled.flatMap((s) => (s.status === "fulfilled" ? [s.value] : []));
    expect(fulfilled).toContain("sent");
    expect(fulfilled.every((o) => o === "sent" || o === "duplicate")).toBe(true);
    for (const s of settled) {
      if (s.status === "rejected") expect(s.reason).toMatchObject({ httpStatus: 503 });
    }
    const distinctPayloads = new Set(sendEmail.mock.calls.map((c) => JSON.stringify(c[0])));
    expect(distinctPayloads.size).toBe(1);
    expect(sendEmail.mock.calls.every((c) => (c[0] as { idempotencyKey?: string }).idempotencyKey === "paddle|sale-a-1|buyer_receipt")).toBe(true);
    // The buyer gets one email: a second send can only repeat the same bytes under the same key.
    expect(inbox.size).toBe(1);
    const callsAfterConcurrent = sendEmail.mock.calls.length;

    const links = await pg.query<{ count: string }>(
      "select count(*)::text as count from public.download_events where sale_id = $1 and event_type = 'link_issued'",
      ["sale-a-1"],
    );
    expect(Number(links.rows[0]?.count)).toBe(1);

    const sends = await pg.query<{ state: string; fence: string }>(
      "select state, fence::text as fence from public.delivery_sends where provider = $1 and sale_id = $2 and send_kind = $3",
      ["paddle", "sale-a-1", GLOBAL.delivery.send_kind],
    );
    expect(sends.rows).toHaveLength(1);
    expect(sends.rows[0]?.state).toBe("sent");

    // Subsequent sequential claim for same provider/sale/kind is also a duplicate (still 1 email),
    // while a different provider with the same saleId is scoped independently.
    await expect(deliverSale({ ...sale, fence: 1 }, deps)).resolves.toBe("duplicate");
    await expect(deliverSale({ ...sale, provider: "fungies", fence: 1 }, deps)).resolves.toBe("sent");
    expect(sendEmail).toHaveBeenCalledTimes(callsAfterConcurrent + 1);
  });

  it("case (b): ambiguous failures (transport error, 5xx, timeout) keep state='claimed' and retries do not resend", async () => {
    const cases: Array<{ name: string; failWith: () => Promise<unknown>; timeoutMs?: number }> = [
      { name: "transport error", failWith: () => Promise.reject(new Error("socket hang up")) },
      { name: "Resend 5xx", failWith: () => Promise.reject(new EmailSendError("Resend error (503)", true, 503, false)) },
      { name: "timeout", failWith: () => new Promise<never>(() => {}), timeoutMs: 20 },
    ];

    for (const [idx, c] of cases.entries()) {
      const saleId = `sale-b-${idx}`;
      const sendEmail = vi.fn<(input: unknown) => Promise<unknown>>()
        .mockImplementationOnce(c.failWith)
        .mockResolvedValueOnce({ id: "should-never-send" });
      const deps = makeDeps(sendEmail, undefined, c.timeoutMs);
      const sale = { provider: "paddle", saleId, productAlias: "alias-1", buyerEmail: "buyer@example.com" };

      await expect(deliverSale({ ...sale, fence: 1 }, deps)).rejects.toThrow();

      const beforeRetry = await pg.query<{ state: string; fence: string }>(
        "select state, fence::text as fence from public.delivery_sends where provider = 'paddle' and sale_id = $1",
        [saleId],
      );
      expect(beforeRetry.rows).toEqual([{ state: "claimed", fence: "1" }]);

      // H1: a retry with a higher fence resends the stored message: the same payload under the same key.
      await expect(deliverSale({ ...sale, fence: 2 }, deps)).resolves.toBe("sent");
      expect(sendEmail).toHaveBeenCalledTimes(2);
      expect(sendEmail.mock.calls[1][0]).toEqual(sendEmail.mock.calls[0][0]);

      const links = await pg.query<{ count: string }>(
        "select count(*)::text as count from public.download_events where sale_id = $1 and event_type = 'link_issued'",
        [saleId],
      );
      expect(Number(links.rows[0]?.count)).toBe(1);
    }

    // Contrast: definite 422 rejection frees the claim so a retry CAN send.
    const defSend = vi.fn<(input: unknown) => Promise<unknown>>()
      .mockRejectedValueOnce(new EmailSendError("Resend error (422)", false, 422, true))
      .mockResolvedValueOnce({ id: "email-def" });
    const defDeps = makeDeps(defSend);
    const defSale = { provider: "paddle", saleId: "sale-b-def", productAlias: "alias-1", buyerEmail: "buyer@example.com" };
    await expect(deliverSale({ ...defSale, fence: 1 }, defDeps)).rejects.toThrow("Resend error (422)");
    await expect(deliverSale({ ...defSale, fence: 2 }, defDeps)).resolves.toBe("sent");
    expect(defSend).toHaveBeenCalledTimes(2);
  });

  it("case (c): stale fence is rejected across deliverSale (claim, pre-send, markSent), ledger writes, and SQL triggers", async () => {
    const sendEmail = vi.fn(async (_input: unknown) => ({ id: "email-c" }));
    const deps = makeDeps(sendEmail);
    const sale = { provider: "paddle", saleId: "sale-c-1", productAlias: "alias-1", buyerEmail: "buyer@example.com" };

    // 1) Worker 2 claims & sends with fence=2; stale Worker 1 with fence=1 is rejected at claim.
    await expect(deliverSale({ ...sale, fence: 2 }, deps)).resolves.toBe("sent");
    await expect(deliverSale({ ...sale, fence: 1 }, deps)).rejects.toThrow(StaleFenceError);
    expect(sendEmail).toHaveBeenCalledTimes(1);

    // 2) Worker 1 (fence=1) claims first, stalls in createShortLink while Worker 2 (fence=2) supersedes;
    //    assertSendFence rejects Worker 1 BEFORE calling sendEmail.
    let releaseShortLink!: () => void;
    const shortLinkGate = new Promise<void>((r) => { releaseShortLink = r; });
    const slowSend = vi.fn(async () => ({ id: "slow" }));
    const slowShortLink = vi.fn(async (u: string) => {
      await shortLinkGate;
      return `https://go.expanpress.com/slow?to=${encodeURIComponent(u)}`;
    });
    const sale2 = { provider: "paddle", saleId: "sale-c-2", productAlias: "alias-1", buyerEmail: "buyer@example.com" };
    const p1 = deliverSale({ ...sale2, fence: 1 }, makeDeps(slowSend, slowShortLink));
    // Wait until Worker 1 has inserted its claim and entered createShortLink
    await vi.waitFor(() => expect(slowShortLink).toHaveBeenCalledTimes(1));
    // Worker 2 arrives with fence=2 before Worker 1 has stored a message. It takes the claim and mints its own message.
    // (Before this fix it answered 'duplicate' and the sale was stranded.)
    await expect(deliverSale({ ...sale2, fence: 2 }, makeDeps(slowSend))).resolves.toBe("sent");
    releaseShortLink();
    // Worker 1 is stale: its fence assertion fails before any send, so only Worker 2's email went out.
    await expect(p1).rejects.toThrow(StaleFenceError);
    expect(slowSend).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(slowSend.mock.calls[0])).not.toContain("/slow?to=");

    // 3) Stale fence on ledger writes (appendSale + appendRefund): fence=2 succeeds, stale fence=1 rejected.
    const salesFile = join(tmpDir, "sales.jsonl");
    const staleFile = join(tmpDir, "stale_sales.jsonl");
    const orderRecord: SaleRecord = {
      ts: "2026-11-16T12:00:00.000Z",
      sale_id: "sale-c-order",
      provider: "paddle",
      product_id: "alias-1",
      amount_usd: 39,
      creator_id: "creator_1",
      creator_split_pct: 50,
      creator_split_usd: 19.5,
      our_split_usd: 19.5,
      currency: "USD",
    };
    await appendSale(orderRecord, salesFile, 2);
    await expect(appendSale({ ...orderRecord, amount_usd: 99 }, staleFile, 1)).rejects.toThrow(StaleFenceError);

    const row = await pg.query<{ amount_usd: string; fence: string }>(
      "select amount_usd::text, fence::text from public.orders where provider = 'paddle' and sale_id = 'sale-c-order' and event_type = 'sale'",
    );
    expect(Number(row.rows[0]?.amount_usd)).toBe(39);
    expect(row.rows[0]?.fence).toBe("2");
    expect(() => readFsSync(staleFile, "utf8")).toThrow();

    await appendRefund({ provider: "paddle", sale_id: "sale-c-order", ts: "2026-11-16T12:05:00.000Z" }, salesFile, 2);
    await expect(
      appendRefund({ provider: "paddle", sale_id: "sale-c-order", ts: "2026-11-16T12:06:00.000Z" }, staleFile, 1),
    ).rejects.toThrow(StaleFenceError);

    // 4) Direct SQL trigger check: even raw UPDATE cannot lower fence or revert 'sent' -> 'claimed'.
    await expect(
      pg.query("update public.delivery_sends set fence = 1 where provider = 'paddle' and sale_id = 'sale-c-1'"),
    ).rejects.toThrow(/stale fence token/);
    await expect(
      pg.query("update public.delivery_sends set state = 'claimed' where provider = 'paddle' and sale_id = 'sale-c-1'"),
    ).rejects.toThrow(/invalid state transition/);
    await expect(
      pg.query("update public.orders set fence = 1 where provider = 'paddle' and sale_id = 'sale-c-order' and event_type = 'sale'"),
    ).rejects.toThrow(/stale fence token/);
  });

  it("case (d): simulated lock expiry with two overlapping workers produces exactly one link and one email", async () => {
    // Timing 1: Worker 1 pauses inside sendEmail past lock TTL (300s); Worker 2 acquires expired lock
    // with fence=2, sees Option A claim, sends nothing; Worker 1 wakes up and its markDeliverySent(fence=1) is rejected.
    const salesFile = join(tmpDir, "expiry1.jsonl");
    let worker1InSend!: () => void;
    const worker1InSendDone = new Promise<void>((r) => { worker1InSend = r; });
    let releaseWorker1Send!: () => void;
    const worker1SendGate = new Promise<void>((r) => { releaseWorker1Send = r; });

    const sendEmail1 = vi.fn(async (_input: unknown) => {
      worker1InSend();
      await worker1SendGate;
      return { id: "e-w1" };
    });
    const sendEmail2 = vi.fn(async (_input: unknown) => ({ id: "e-w2" }));
    const lockKey = `${GLOBAL.payments.webhook_lock_sale_prefix}paddle:sale-d-1`;

    const runWorker = (workerSend: ReturnType<typeof vi.fn>) =>
      withIdempotencyLock(lockKey, async (fence) => {
        await appendSale(
          {
            ts: "2026-11-16T12:00:00.000Z",
            sale_id: "sale-d-1",
            provider: "paddle",
            product_id: "alias-1",
            amount_usd: 39,
            creator_id: "creator_1",
            creator_split_pct: 50,
            creator_split_usd: 19.5,
            our_split_usd: 19.5,
            currency: "USD",
          },
          salesFile,
          fence,
        );
        await deliverSaleForWebhook(
          { provider: "paddle", saleId: "sale-d-1", productAlias: "alias-1", buyerEmail: "buyer@example.com", fence },
          makeDeps(workerSend),
        );
        return { status: 200, payload: { ok: true, recorded: true } };
      });

    const pWorker1 = runWorker(sendEmail1);
    await worker1InSendDone;

    // Advance clock past lock TTL (300s) so Redis lock expires while Worker 1 is stalled in sendEmail.
    redisState.nowMs += (GLOBAL.payments.webhook_lock_ttl_seconds + 1) * 1000;

    // Worker 2 acquires lock with fence=2 and runs overlapping with stalled Worker 1.
    // Worker 2 owns fence 2 and finds Worker 1's stored message: it resends those exact bytes under the same key.
    const res2 = await runWorker(sendEmail2);
    expect(res2.status).toBe(200);
    expect(sendEmail2).toHaveBeenCalledTimes(1);
    expect(sendEmail2.mock.calls[0][0]).toEqual(sendEmail1.mock.calls[0][0]);

    // Release Worker 1: markDeliverySent(fence=1) is rejected as stale (stored fence is 2).
    releaseWorker1Send();
    await expect(pWorker1).rejects.toThrow(StaleFenceError);

    expect(sendEmail1).toHaveBeenCalledTimes(1);
    expect(sendEmail2).toHaveBeenCalledTimes(1);

    const links1 = await pg.query<{ count: string }>(
      "select count(*)::text as count from public.download_events where sale_id = 'sale-d-1' and event_type = 'link_issued'",
    );
    expect(Number(links1.rows[0]?.count)).toBe(1);

    // Timing 2: Worker 1 pauses BEFORE appendSale/deliverSale past TTL; Worker 2 finishes with fence=2;
    // Worker 1 resumes with stale fence=1 and is rejected before writing or sending.
    const salesFile2 = join(tmpDir, "expiry2.jsonl");
    let worker1BeforeWrite!: () => void;
    const worker1BeforeWriteDone = new Promise<void>((r) => { worker1BeforeWrite = r; });
    let releaseWorker1Write!: () => void;
    const worker1WriteGate = new Promise<void>((r) => { releaseWorker1Write = r; });

    const lockKey2 = `${GLOBAL.payments.webhook_lock_sale_prefix}paddle:sale-d-2`;
    const sendA = vi.fn(async () => ({ id: "e-a" }));
    const sendB = vi.fn(async () => ({ id: "e-b" }));

    const pSlow = withIdempotencyLock(lockKey2, async (fence) => {
      worker1BeforeWrite();
      await worker1WriteGate;
      await appendSale(
        {
          ts: "2026-11-16T12:00:00.000Z",
          sale_id: "sale-d-2",
          provider: "paddle",
          product_id: "alias-1",
          amount_usd: 39,
          creator_id: "creator_1",
          creator_split_pct: 50,
          creator_split_usd: 19.5,
          our_split_usd: 19.5,
          currency: "USD",
        },
        salesFile2,
        fence,
      );
      await deliverSaleForWebhook(
        { provider: "paddle", saleId: "sale-d-2", productAlias: "alias-1", buyerEmail: "buyer@example.com", fence },
        makeDeps(sendA),
      );
      return { status: 200, payload: { ok: true, recorded: true } };
    });

    await worker1BeforeWriteDone;
    redisState.nowMs += (GLOBAL.payments.webhook_lock_ttl_seconds + 1) * 1000;

    await withIdempotencyLock(lockKey2, async (fence) => {
      await appendSale(
        {
          ts: "2026-11-16T12:00:00.000Z",
          sale_id: "sale-d-2",
          provider: "paddle",
          product_id: "alias-1",
          amount_usd: 39,
          creator_id: "creator_1",
          creator_split_pct: 50,
          creator_split_usd: 19.5,
          our_split_usd: 19.5,
          currency: "USD",
        },
        salesFile2,
        fence,
      );
      await deliverSaleForWebhook(
        { provider: "paddle", saleId: "sale-d-2", productAlias: "alias-1", buyerEmail: "buyer@example.com", fence },
        makeDeps(sendB),
      );
      return { status: 200, payload: { ok: true, recorded: true } };
    });

    releaseWorker1Write();
    await expect(pSlow).rejects.toThrow(StaleFenceError);
    expect(sendA).not.toHaveBeenCalled();
    expect(sendB).toHaveBeenCalledTimes(1);

    const links2 = await pg.query<{ count: string }>(
      "select count(*)::text as count from public.download_events where sale_id = 'sale-d-2' and event_type = 'link_issued'",
    );
    expect(Number(links2.rows[0]?.count)).toBe(1);
    const sends2 = await pg.query<{ state: string; fence: string }>(
      "select state, fence::text as fence from public.delivery_sends where provider = 'paddle' and sale_id = 'sale-d-2'",
    );
    expect(sends2.rows).toEqual([{ state: "sent", fence: "2" }]);
  });
});

// B2 + H1: a held claim resends its stored message (identical bytes, same idempotency key) and is never a silent 200.
// A held claim with NO stored message (a pre-migration row) cannot be resent identically, and a new link could be a second
// email, so it is never resent or re-minted: it is flagged for manual reconciliation and answers 503.
describe("stuck claim visibility (B2 + H1): held claims resend the stored message; rows without one are flagged for manual reconciliation", () => {
  it("a held claim resends its stored message identically and logs no manual flag", async () => {
    const sendEmail = vi.fn<(input: unknown) => Promise<unknown>>()
      .mockRejectedValueOnce(new Error("socket hang up"))
      .mockResolvedValue({ id: "resent" });
    const deps = makeDeps(sendEmail);
    const sale = { provider: "paddle", saleId: "sale-h-1", productAlias: "alias-1", buyerEmail: "buyer@example.com" };
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      await expect(deliverSale({ ...sale, fence: 1 }, deps)).rejects.toMatchObject({ httpStatus: 503 });

      await expect(deliverSale({ ...sale, fence: 2 }, deps)).resolves.toBe("sent");
      expect(errSpy.mock.calls.some((c) => String(c[0]).includes("MANUAL RECONCILE"))).toBe(false);
      expect(sendEmail).toHaveBeenCalledTimes(2);
      expect(sendEmail.mock.calls[1][0]).toEqual(sendEmail.mock.calls[0][0]);
    } finally {
      errSpy.mockRestore();
    }
  });

  it("a held claim with no stored message is never resent or re-minted: 503, nothing sent, flagged for manual reconciliation", async () => {
    const sendEmail = vi.fn<(input: unknown) => Promise<unknown>>()
      .mockRejectedValueOnce(new Error("socket hang up"))
      .mockResolvedValue({ id: "minted" });
    const deps = makeDeps(sendEmail);
    const sale = { provider: "paddle", saleId: "sale-h-2", productAlias: "alias-1", buyerEmail: "buyer@example.com" };
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      await expect(deliverSale({ ...sale, fence: 1 }, deps)).rejects.toMatchObject({ httpStatus: 503 });
      // Simulate a pre-migration held row: no stored message.
      await pg.exec("update public.delivery_sends set link_ciphertext = null, created_at = '2026-11-01T00:00:00Z' where sale_id = 'sale-h-2'");

      await expect(deliverSale({ ...sale, fence: 3 }, deps)).rejects.toMatchObject({ httpStatus: 503 });
      expect(errSpy.mock.calls.some((c) => String(c[0]).includes("MANUAL RECONCILE sale=sale-h-2 provider=paddle"))).toBe(true);
      expect(sendEmail).toHaveBeenCalledTimes(1);
      expect(errSpy.mock.calls.flat().map(String).join("\n")).not.toContain("buyer@example.com");
      const rows = await pg.query("select state from public.delivery_sends where sale_id = 'sale-h-2'");
      expect(rows.rows).toEqual([{ state: "claimed" }]); // kept for the operator, not re-minted
    } finally {
      errSpy.mockRestore();
    }
  });

  it("listStuckDeliveryClaims returns only 'claimed' rows at least the threshold old", async () => {
    await pg.exec(`
      insert into public.delivery_sends (provider, sale_id, send_kind, fence, state, created_at) values
        ('paddle', 'stuck-1', 'buyer_receipt', 1, 'claimed', now() - interval '2 hours'),
        ('paddle', 'fresh-1', 'buyer_receipt', 1, 'claimed', now()),
        ('paddle', 'sent-old', 'buyer_receipt', 1, 'sent', now() - interval '2 hours');
    `);
    const stuck = await listStuckDeliveryClaims(GLOBAL.delivery.stuck_claim_after_seconds * 1000);
    expect(stuck.map((s) => [s.provider, s.saleId, s.sendKind, s.fence])).toEqual([["paddle", "stuck-1", "buyer_receipt", 1]]);
    expect(Number.isNaN(Date.parse(stuck[0].claimedAt))).toBe(false);
  });
});

// A full refund and a delivery of the same sale, in every order. Both sides run against the real tables: the refund writes its
// mark and then expires links, the delivery inserts its link and then looks for the mark.
describe("a refunded sale never keeps a working download link", () => {
  const SALE = { provider: "whop", saleId: "pay_refund", productAlias: "alias-1", buyerEmail: "buyer@example.com" };
  const refund = () => revokeDownloadLinks({ providerName: "whop", saleId: SALE.saleId, refunded: "full" });
  const activeLinks = async () =>
    (await pg.query("select 1 from public.download_events where sale_id = $1 and event_type = 'link_issued' and expires_at > now()", [SALE.saleId])).rows.length;
  let savedSince: string;
  beforeEach(() => {
    savedSince = GLOBAL.delivery.stored_message_since;
    GLOBAL.delivery.stored_message_since = "2000-01-01T00:00:00.000Z";
  });
  afterEach(() => {
    GLOBAL.delivery.stored_message_since = savedSince;
  });

  it("refund first: nothing is claimed, issued or sent", async () => {
    const sendEmail = vi.fn(async () => ({ id: "e" }));
    expect(await refund()).toBe("no_active_link");
    expect(await deliverSale(SALE, makeDeps(sendEmail))).toBe("refunded");
    expect(sendEmail).not.toHaveBeenCalled();
    expect((await pg.query("select 1 from public.download_events")).rows).toHaveLength(0);
    expect((await pg.query("select 1 from public.delivery_sends")).rows).toHaveLength(0);
  });

  it.each(["before", "after"] as const)("refund during delivery, just %s the link row is written: no email, no working link, no held claim", async (when) => {
    const sendEmail = vi.fn(async () => ({ id: "e" }));
    const deps = makeDeps(sendEmail);
    const record = deps.db.recordLinkIssued;
    deps.db.recordLinkIssued = async (row) => {
      if (when === "before") await refund();
      const inserted = await record(row);
      if (when === "after") await refund();
      return inserted;
    };
    expect(await deliverSale(SALE, deps)).toBe("refunded");
    expect(sendEmail).not.toHaveBeenCalled();
    expect(await activeLinks()).toBe(0);
    expect((await pg.query("select 1 from public.delivery_sends")).rows).toHaveLength(0);
  });

  it("refund after the last check: the email may go out, but its link is already dead", async () => {
    const sendEmail = vi.fn(async () => ({ id: "e" }));
    const shortLink = vi.fn(async (u: string) => {
      expect(await refund()).toBe("revoked");
      return u;
    });
    expect(await deliverSale(SALE, makeDeps(sendEmail, shortLink))).toBe("sent");
    expect(await activeLinks()).toBe(0);
  });

  it("refund before a retry: the stored message is not sent again", async () => {
    const sendEmail = vi.fn(async () => {
      throw new EmailSendError("timeout", { definite: false } as never);
    });
    const deps = makeDeps(sendEmail);
    await expect(deliverSale(SALE, deps)).rejects.toMatchObject({ httpStatus: 503 });
    const sentBefore = sendEmail.mock.calls.length;
    expect(await refund()).toBe("revoked");
    expect(await deliverSale(SALE, deps)).toBe("refunded");
    expect(sendEmail).toHaveBeenCalledTimes(sentBefore);
  });

  it.each(["marked but the link not yet expired", "lookup fails"])("retry of a held claim, %s: nothing is sent", async (when) => {
    const sendEmail = vi.fn(async () => {
      throw new EmailSendError("timeout", { definite: false } as never);
    });
    const deps = makeDeps(sendEmail);
    await expect(deliverSale(SALE, deps)).rejects.toMatchObject({ httpStatus: 503 });
    const sentBefore = sendEmail.mock.calls.length;
    const marked = when !== "lookup fails";
    deps.db.saleRefunded = async () => {
      if (marked) return true;
      throw new Error("down");
    };
    if (marked) expect(await deliverSale(SALE, deps)).toBe("refunded");
    else await expect(deliverSale(SALE, deps)).rejects.toMatchObject({ httpStatus: 503 });
    expect(await activeLinks()).toBe(1); // still live in the table, so only the refund check stopped the send
    expect(sendEmail).toHaveBeenCalledTimes(sentBefore);
    const claims = (await pg.query("select state, link_ciphertext is null as cleared from public.delivery_sends")).rows;
    expect(claims).toEqual([marked ? { state: "sent", cleared: true } : { state: "claimed", cleared: false }]);
    if (!marked) return;
    // The claim is closed, so a further repeat makes neither a new link nor a new short link, and sends nothing.
    const shortLink = vi.fn(async (u: string) => u);
    const again = makeDeps(sendEmail, shortLink);
    again.db.saleRefunded = async () => true;
    expect(await deliverSale(SALE, again)).toBe("refunded");
    expect(shortLink).not.toHaveBeenCalled();
    expect(await activeLinks()).toBe(1);
    expect(sendEmail).toHaveBeenCalledTimes(sentBefore);
  });

  it("a refund of another provider's sale with the same id does not stop this delivery", async () => {
    await revokeDownloadLinks({ providerName: "paddle", saleId: SALE.saleId, refunded: "full" });
    expect(await deliverSale(SALE, makeDeps(vi.fn(async () => ({ id: "e" }))))).toBe("sent");
    expect(await activeLinks()).toBe(1);
  });

  it("repeating a refund writes one mark", async () => {
    await refund();
    await refund();
    expect((await pg.query("select details from public.audit_log where event = 'SALE_REFUNDED'")).rows).toEqual([{ details: { provider: "whop", sale_id: SALE.saleId } }]);
  });
});

/** Rows from docs/testing/pairwise/refund_booking.model.txt (PICT). */
type BookingRow = Record<"notice" | "sale" | "refund_row" | "write" | "other_provider" | "heal", string>;
const [bookingHead, ...bookingLines] = readFileSync(join(import.meta.dirname, "../../docs/testing/pairwise/refund_booking.rows.tsv"), "utf8").trim().split(/\r?\n/).map((line) => line.split("\t"));
const bookingRows = bookingLines.map((cells) => Object.fromEntries(bookingHead.map((name, i) => [name, cells[i]])) as BookingRow);

describe("a refund books itself", () => {
  it("the committed rows are what PICT makes of the model", () => {
    const file = (name: string) => join(import.meta.dirname, "../../docs/testing/pairwise", name);
    const made = execFileSync("/usr/local/bin/pict", [file("refund_booking.model.txt"), `/e:${file("refund_booking.seed.tsv")}`], { encoding: "utf8" });
    expect(readFileSync(file("refund_booking.rows.tsv"), "utf8").replaceAll("\r", "")).toBe(made.replaceAll("\r", ""));
  });

  const ID = "pay_books";
  const record = (provider: string): SaleRecord => ({ ts: "2026-12-26T12:00:00.000Z", sale_id: ID, provider, product_id: "alias-1", amount_usd: 9, creator_id: "c1", creator_split_pct: 50, creator_split_usd: 4.5, our_split_usd: 4.5, currency: "USD" });
  // The ledger's local file is this process's own and would remember the row of an earlier case.
  const storeSale = (provider = "whop") => appendSale(record(provider), join(tmpDir, "sales.jsonl"), 5);
  const notice = (refundId: string, amount: number) => revokeDownloadLinks({ providerName: "whop", saleId: ID, refundId, refunded: { amount, currency: "usd" } });
  const refunds = async () =>
    (await pg.query("select provider, amount_usd::float, creator_split_usd::float, our_split_usd::float, provider_adjustment_id, occurred_at from public.orders where sale_id = $1 and event_type = 'refund'", [ID])).rows as Array<Record<string, unknown>>;
  const markedAt = async () => (await pg.query<{ at: Date }>("select at from public.audit_log where event = 'SALE_REFUNDED'")).rows[0]?.at;

  /** The first write of a refund row fails, before it or after it reached the table. */
  function breakFirstWrite(when: "before" | "after") {
    const real = pg.query.bind(pg);
    let broken = false;
    const spy = vi.spyOn(pg, "query").mockImplementation(async (sql: string, ...rest: unknown[]) => {
      const isWrite = !broken && /^insert into public\."orders"/.test(sql.trim());
      if (isWrite) broken = true;
      if (isWrite && when === "before") throw new Error("connection lost");
      const result = await real(sql, ...(rest as [unknown[]]));
      if (isWrite) throw new Error("connection lost");
      return result;
    });
    onTestFinished(() => spy.mockRestore());
  }

  beforeEach(async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    await pg.exec(`create table if not exists public.payment_sale_snapshots (provider text, sale_id text, total_usd numeric, presentment_currency text, presentment_total numeric);
      delete from public.payment_sale_snapshots;
      insert into public.payment_sale_snapshots values ('whop', '${ID}', 9, null, null);`);
    rmSync(ownSalesFile, { force: true });
  });
  afterEach(() => {
    rmSync(ownSalesFile, { force: true });
    vi.restoreAllMocks();
  });

  it.each(bookingRows)("notice $notice, sale $sale, refund row $refund_row, write $write, other provider $other_provider, healed by $heal", async (row) => {
    if (row.sale === "stored") await storeSale();
    if (row.other_provider === "same_id") await storeSale("paddle");
    if (row.refund_row === "by_provider_notice") await appendRefund({ provider: "whop", sale_id: ID, ts: "2026-12-26T13:00:00.000Z", provider_adjustment_id: "adj_1" }, join(tmpDir, "sales.jsonl"), 7);
    if (row.write !== "ok") breakFirstWrite(row.write === "lost_answer" ? "after" : "before");

    const send = async () => {
      if (row.notice === "checked_full") return await revokeDownloadLinks({ providerName: "whop", saleId: ID, refunded: "full" });
      if (row.notice === "half") return await notice("rf_1", 4.5);
      if (row.notice === "two_halves") await notice("rf_1", 4.5);
      return await (row.notice === "two_halves" ? notice("rf_2", 4.5) : notice("rf_1", 9));
    };
    if (row.write === "fails") await expect(send()).rejects.toThrow("connection lost");
    else await send();
    if (row.sale === "comes_later") {
      expect(await refunds()).toEqual([]);
      await storeSale();
    }

    const once = async () => {
      if (row.heal === "same_notice") await send();
      else if (row.heal === "sale_notice") await applyRecordedRefunds("whop", ID);
      else await bookMissedRefunds();
    };
    if (row.heal !== "nothing") for (let i = 0; i < 2; i += 1) await once();

    if (row.notice === "half" || row.other_provider === "same_id") expect(await refunds()).toEqual([]);
    else if (row.refund_row === "by_provider_notice") expect(await refunds()).toEqual([expect.objectContaining({ provider: "whop", provider_adjustment_id: "adj_1", occurred_at: new Date("2026-12-26T13:00:00.000Z") })]);
    else expect(await refunds()).toEqual([{ provider: "whop", amount_usd: 9, creator_split_usd: -4.5, our_split_usd: -4.5, provider_adjustment_id: null, occurred_at: await markedAt() }]);
  });

  const lost = (amount: number) => revokeDownloadLinks({ providerName: "whop", saleId: ID, disputeId: "dspt_1", refunded: { amount, currency: "usd" } });
  // A lost or prevented dispute is judged alone: a prevented one can follow a refund of the same money.
  it.each([
    ["the whole amount", [], 9, 1],
    ["the whole amount after a refund notice of it", [9], 9, 1],
    ["one half, after a refund notice of the same half", [4.5], 4.5, 0],
  ])("a dispute that is over: %s, before the sale is stored and after", async (_case, refundedBefore, amount, rowsWanted) => {
    await storeSale();
    for (const part of refundedBefore) await notice("rf_1", part);
    await lost(amount);
    expect(await refunds()).toHaveLength(rowsWanted);

    await pg.exec("delete from public.orders; delete from public.audit_log; delete from public.payment_sale_snapshots");
    rmSync(ownSalesFile, { force: true });
    for (const part of refundedBefore) await notice("rf_1", part);
    expect(await lost(amount)).toBe("amount_unverified");
    await storeSale();
    await pg.query("insert into public.payment_sale_snapshots values ('whop', $1, 9, null, null)", [ID]);
    await applyRecordedRefunds("whop", ID);
    await applyRecordedRefunds("whop", ID);
    expect(await refunds()).toHaveLength(rowsWanted);
  });

  it("a dispute whose notices name two amounts is left to a person, before the sale is stored and after; another dispute is judged alone", async () => {
    await storeSale();
    expect(await lost(4.5)).toBe("partial_refund");
    expect(await lost(9)).toBe("amount_unverified");
    expect(await refunds()).toEqual([]);
    await applyRecordedRefunds("whop", ID);
    expect(await refunds()).toEqual([]);

    const second = (amount: number) => revokeDownloadLinks({ providerName: "whop", saleId: ID, disputeId: `dspt_2_${amount}`, refunded: { amount, currency: "usd" } });
    expect(await second(4.5)).toBe("partial_refund");
    await second(9);
    expect(await refunds()).toHaveLength(1);
  });

  it("a repeated notice repairs the local file once when only the database has the row", async () => {
    await storeSale();
    await notice("rf_1", 9);
    rmSync(ownSalesFile, { force: true });
    for (let i = 0; i < 2; i += 1) await notice("rf_1", 9);
    const rows = readFileSync(ownSalesFile, "utf8").trim().split("\n").map((line) => JSON.parse(line) as SaleRecord);
    expect(rows.filter((row) => row.event_type === "refund" && row.sale_id === ID)).toHaveLength(1);
  });

  it("the daily check books and reports only what is missing, and one sale that fails does not stop the others", async () => {
    await storeSale();
    const sb = makePgliteSupabaseClient(pg) as never;
    await markSaleRefunded(sb, "whop", "pay_unknown", AbortSignal.timeout(5000));
    await markSaleRefunded(sb, "whop", ID, AbortSignal.timeout(5000));
    breakFirstWrite("before");
    await expect(bookMissedRefunds()).rejects.toThrow(`1 of 2 refunded sales could not be checked: whop:${ID}`);
    await expect(bookMissedRefunds()).resolves.toEqual({ marks_checked: 2, refunds_booked: 1, marks_without_sale: 1 });
    await expect(bookMissedRefunds()).resolves.toEqual({ marks_checked: 2, refunds_booked: 0, marks_without_sale: 1 });
  });

  // Postgres quotes a row in the text of some faults, and orders hold the buyer's hash and click id.
  it.each([
    ["the marks", /audit_log[\s\S]*order by/i, "check"],
    ["the refund rows of a page", /"orders"[^;]*= any/i, "check"],
    ["one mark", /select "at"/i, "check"],
    ["one sale", /select[^;]*"email_hash"[^;]*"orders"/i, "check"],
    ["one mark, after a notice", /select "at"/i, "notice"],
    ["one sale, after a notice", /select[^;]*"email_hash"[^;]*"orders"/i, "notice"],
    ["the refund it writes, after a notice", /insert into public\."orders"/i, "notice"],
  ])("a fault says the code and never the text of the database: %s", async (_what, failing, from) => {
    await storeSale();
    const sb = makePgliteSupabaseClient(pg) as never;
    await markSaleRefunded(sb, "whop", ID, AbortSignal.timeout(5000));
    rmSync(ownSalesFile, { force: true });
    const real = pg.query.bind(pg);
    vi.spyOn(pg, "query").mockImplementation(async (sql: string, ...rest: unknown[]) => {
      if (failing.test(sql)) throw Object.assign(new Error("row of buyer-sentinel"), { code: "22P02" });
      return real(sql, ...(rest as [unknown[]]));
    });
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const fault = await (from === "check" ? bookMissedRefunds() : bookMarkedRefund(sb, "whop", ID, AbortSignal.timeout(5000))).catch((err: unknown) => err);
    // inspect follows causes and shows the message of an Error, which JSON leaves out.
    const said = inspect([fault, log.mock.calls], { depth: 8 });
    expect(fault).toBeInstanceOf(Error);
    expect(said).toContain("22P02");
    expect(said).not.toContain("buyer-sentinel");
  });

  it("the daily check reports what it repaired, also when a later page cannot be read", async () => {
    await storeSale();
    await markSaleRefunded(makePgliteSupabaseClient(pg) as never, "whop", ID, AbortSignal.timeout(5000));
    await pg.exec("insert into public.audit_log (event, details, idempotency_key) select 'SALE_REFUNDED', jsonb_build_object('provider', 'whop', 'sale_id', 's' || n), 'k' || n from generate_series(1, 100) n");
    const real = pg.query.bind(pg);
    let pages = 0;
    vi.spyOn(pg, "query").mockImplementation(async (sql: string, ...rest: unknown[]) => {
      if (/audit_log[\s\S]*order by/i.test(sql) && ++pages === 2) throw new Error("connection lost");
      return real(sql, ...(rest as [unknown[]]));
    });
    vi.mocked(reportPaymentFault).mockClear();
    await expect(bookMissedRefunds()).rejects.toThrow("list failed: connection lost");
    expect(reportPaymentFault).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ message: expect.stringContaining(`whop:${ID}`) }), expect.objectContaining({ area: "ledger.refund_check" }));
  });

  it("the daily check asks once per page, not once per sale, when nothing is missing", async () => {
    await pg.exec(`insert into public.audit_log (event, details, idempotency_key) select 'SALE_REFUNDED', jsonb_build_object('provider', 'whop', 'sale_id', 's' || n), 'k' || n from generate_series(1, 150) n;
      insert into public.orders (provider, sale_id, product_id, creator_id, amount_usd, creator_split_pct, creator_split_usd, our_split_usd, currency, event_type, occurred_at)
      select 'whop', 's' || n, 'alias-1', 'c1', 9, 50, -4.5, -4.5, 'USD', 'refund', now() from generate_series(1, 150) n`);
    const query = vi.spyOn(pg, "query");
    await expect(bookMissedRefunds()).resolves.toEqual({ marks_checked: 150, refunds_booked: 0, marks_without_sale: 0 });
    expect(query).toHaveBeenCalledTimes(4);
  });

  it.each([0, 1, 2, 3, 4])("every read before the write stops with the request (cut off after %i reads): nothing is booked", async (reads) => {
    await storeSale();
    rmSync(ownSalesFile, { force: true });
    const sb = makePgliteSupabaseClient(pg) as never;
    await markSaleRefunded(sb, "whop", ID, AbortSignal.timeout(5000));
    const request = new AbortController();
    if (reads === 0) request.abort();
    const real = pg.query.bind(pg);
    let done = 0;
    vi.spyOn(pg, "query").mockImplementation(async (sql: string, ...rest: unknown[]) => {
      const result = await real(sql, ...(rest as [unknown[]]));
      if (++done === reads) request.abort();
      return result;
    });
    await expect(bookMarkedRefund(sb, "whop", ID, request.signal)).rejects.toThrow("cut off");
    expect(done).toBe(reads); // no further query was sent
    expect(await refunds()).toEqual([]);
  });

  it("the daily check reads more marks than one page holds", async () => {
    await pg.exec("insert into public.audit_log (event, details, idempotency_key) select 'SALE_REFUNDED', jsonb_build_object('provider', 'whop', 'sale_id', 's' || n), 'SALE_REFUNDED:whop:s' || n from generate_series(1, 501) n");
    await expect(bookMissedRefunds()).resolves.toEqual({ marks_checked: 501, refunds_booked: 0, marks_without_sale: 501 });
  });
});

describe("record_refund next to a refund notice", () => {
  const SALE = { provider: "whop", sale_id: "pay_race" };
  const args = { provider: SALE.provider, saleId: SALE.sale_id, apply: true, database: "unittest" };
  const refundRows = async () =>
    (await pg.query("select provider_adjustment_id, occurred_at, fence::int from public.orders where sale_id = $1 and event_type = 'refund'", [SALE.sale_id])).rows;

  /** Books the refund of a notice right before the script's first write: after its check, before its row. */
  function noticeBeforeTheWrite(amountUsd: number, fence: number) {
    const real = pg.query.bind(pg);
    let booked = false;
    const spy = vi.spyOn(pg, "query").mockImplementation(async (sql: string, ...rest: unknown[]) => {
      if (!booked && /^(insert into|update) public\."orders"/.test(sql.trim())) {
        booked = true;
        await real(
          `insert into public.orders (provider, sale_id, product_id, creator_id, amount_usd, creator_split_pct, creator_split_usd, our_split_usd, currency, event_type, provider_adjustment_id, occurred_at, fence)
           values ('whop', 'pay_race', 'alias-1', 'c1', $1, 50, -4.5, -4.5, 'USD', 'refund', 'adj_1', '2026-12-27T09:00:00Z', $2)`,
          [amountUsd, fence],
        );
      }
      return real(sql, ...(rest as [unknown[]]));
    });
    onTestFinished(() => spy.mockRestore());
  }

  beforeEach(async () => {
    vi.stubEnv("SUPABASE_URL", "https://unittest.supabase.co");
    await appendSale({ ts: "2026-12-26T12:00:00.000Z", ...SALE, product_id: "alias-1", amount_usd: 9, creator_id: "c1", creator_split_pct: 50, creator_split_usd: 4.5, our_split_usd: 4.5, currency: "USD" }, join(tmpDir, "sales.jsonl"), 1);
    await markSaleRefunded(makePgliteSupabaseClient(pg) as never, SALE.provider, SALE.sale_id, AbortSignal.timeout(5000));
  });

  it("books the refund when no notice comes", async () => {
    await expect(recordRefund(args)).resolves.toContain("is booked in unittest");
    expect(await refundRows()).toEqual([expect.objectContaining({ provider_adjustment_id: null, fence: 0 })]);
  });

  it.each([
    ["the same refund, no fence", 9, 0, true],
    ["the same refund with a fence", 9, 3, false],
    ["another amount", 5, 0, false],
  ])("keeps what a notice booked between the check and the write: %s", async (_case, amount, fence, passes) => {
    noticeBeforeTheWrite(amount, fence);
    const run = recordRefund(args);
    await (passes ? expect(run).resolves.toContain("is booked") : expect(run).rejects.toThrow(/may be booked or not.*Run it again without --apply/));
    expect(await refundRows()).toEqual([{ provider_adjustment_id: "adj_1", occurred_at: new Date("2026-12-27T09:00:00Z"), fence }]);
    await expect(recordRefund({ ...args, apply: false })).resolves.toContain("already booked");
  });
});
