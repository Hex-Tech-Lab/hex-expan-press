import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

// In-memory stand-in for the Supabase query builder: the rows the retention code reads and writes, nothing more.
type Row = Record<string, unknown>;
const db = vi.hoisted(() => ({
  tables: {} as Record<string, Row[]>,
  failNext: null as null | { table: string; op: "update" | "delete" | "insert" },
}));

function matchesOr(row: Row, expr: string): boolean {
  return expr.split(",").some((clause) => {
    const [col, op, ...rest] = clause.split(".");
    if (op !== "lt" || !col) return false;
    const value = row[col];
    return typeof value === "string" && value < rest.join(".");
  });
}

function fakeFrom(table: string) {
  type Op = "select" | "delete" | "update" | "insert";
  let op: Op = "select";
  let payload: Row = {};
  let limitN: number | null = null;
  const preds: Array<(r: Row) => boolean> = [];
  const run = (): { data: Row[] | null; error: { message: string } | null; count: number | null } => {
    const rows = (db.tables[table] ??= []);
    if (db.failNext && db.failNext.table === table && db.failNext.op === op) {
      db.failNext = null;
      return { data: null, error: { message: `${table} ${op} rejected` }, count: null };
    }
    if (op === "insert") {
      rows.push({ ...payload });
      return { data: [{ ...payload }], error: null, count: 1 };
    }
    const matched = rows.filter((r) => preds.every((p) => p(r)));
    if (op === "update") {
      for (const r of matched) Object.assign(r, payload);
      return { data: matched, error: null, count: matched.length };
    }
    if (op === "delete") {
      db.tables[table] = rows.filter((r) => !matched.includes(r));
      return { data: matched, error: null, count: matched.length };
    }
    return { data: limitN !== null ? matched.slice(0, limitN) : matched, error: null, count: matched.length };
  };
  const api = {
    select: () => api,
    delete: () => {
      op = "delete";
      return api;
    },
    update: (values: Row) => {
      op = "update";
      payload = values;
      return api;
    },
    insert: (values: Row) => {
      op = "insert";
      payload = values;
      return api;
    },
    eq: (col: string, value: unknown) => {
      preds.push((r) => r[col] === value);
      return api;
    },
    in: (col: string, values: unknown[]) => {
      preds.push((r) => values.includes(r[col]));
      return api;
    },
    lt: (col: string, value: string) => {
      preds.push((r) => typeof r[col] === "string" && (r[col] as string) < value);
      return api;
    },
    not: (col: string) => {
      preds.push((r) => r[col] !== null && r[col] !== undefined);
      return api;
    },
    or: (expr: string) => {
      preds.push((r) => matchesOr(r, expr));
      return api;
    },
    limit: (n: number) => {
      limitN = n;
      return api;
    },
    maybeSingle: async () => {
      const r = run();
      return { data: r.data?.[0] ?? null, error: r.error };
    },
    then: (resolve: (v: unknown) => void, reject?: (e: unknown) => void) => {
      try {
        resolve(run());
      } catch (err) {
        reject?.(err);
      }
    },
  };
  return api;
}

vi.mock("@supabase/supabase-js", () => ({
  createClient: () => ({ from: (table: string) => fakeFrom(table) }),
}));

import { GLOBAL } from "../src/settings_registry.ts";
import {
  RetentionStoreError,
  confirmErasureRequest,
  createErasureRequest,
  eraseBuyerContact,
  expireStaleErasureRequests,
  purgeExpiredBuyerData,
} from "../src/retention.ts";

const DAY_MS = 86_400_000;
const NOW = new Date("2029-06-01T00:00:00.000Z");
const EMAIL_HASH = "e".repeat(64);
const OTHER_HASH = "f".repeat(64);
const TOKEN_HASH = "1".repeat(64);
const ago = (days: number, from: Date = NOW) => new Date(from.getTime() - days * DAY_MS).toISOString();

function sale(sale_id: string, email_hash: string | null, occurred_at: string): Row {
  return { provider: "polar", sale_id, event_type: "sale", email_hash, occurred_at, product_id: "p1", amount_usd: 39 };
}
function refund(sale_id: string, email_hash: string | null): Row {
  return { provider: "polar", sale_id, event_type: "refund", email_hash, occurred_at: NOW.toISOString(), product_id: "p1" };
}
function contact(sale_id: string, email_hash: string, captured_at: string): Row {
  return { provider: "polar", sale_id, buyer_email: "buyer@example.com", email_hash, captured_at };
}
const orders = () => db.tables.orders ?? [];
const contacts = () => db.tables.sale_contacts ?? [];
const requests = () => db.tables.erasure_requests ?? [];

describe("buyer contact retention and erasure (retention.ts)", () => {
  beforeEach(() => {
    db.tables = {};
    db.failNext = null;
    vi.stubEnv("SUPABASE_URL", "https://unit.test.supabase.co");
    vi.stubEnv("SUPABASE_SECRET_KEY", "unit-test-key");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("purge deletes contacts captured before the window, keeps recent ones, clears older identity links, and is idempotent", async () => {
    const window = GLOBAL.retention.buyer_contact_days;
    db.tables.sale_contacts = [contact("s_old", EMAIL_HASH, ago(window + 1)), contact("s_new", EMAIL_HASH, ago(10))];
    db.tables.orders = [sale("s_old", EMAIL_HASH, ago(window + 1)), sale("s_new", EMAIL_HASH, ago(10))];

    await expect(purgeExpiredBuyerData(NOW)).resolves.toEqual({ contacts_deleted: 1, order_links_cleared: 1 });

    expect(contacts().map((c) => c.sale_id)).toEqual(["s_new"]);
    expect(orders().find((o) => o.sale_id === "s_old")?.email_hash).toBeNull();
    expect(orders().find((o) => o.sale_id === "s_new")?.email_hash).toBe(EMAIL_HASH);
    await expect(purgeExpiredBuyerData(NOW)).resolves.toEqual({ contacts_deleted: 0, order_links_cleared: 0 });
  });

  it("erasure removes the contact and the identity link from this buyer's sales and leaves other buyers untouched", async () => {
    db.tables.orders = [sale("s1", EMAIL_HASH, ago(5)), sale("s2", OTHER_HASH, ago(5))];
    db.tables.sale_contacts = [contact("s1", EMAIL_HASH, ago(5)), contact("s2", OTHER_HASH, ago(5))];

    await expect(eraseBuyerContact(EMAIL_HASH)).resolves.toEqual({ erased_sales: 1, retained: [] });

    expect(contacts().map((c) => c.sale_id)).toEqual(["s2"]);
    expect(orders().find((o) => o.sale_id === "s1")?.email_hash).toBeNull();
    expect(orders().find((o) => o.sale_id === "s2")?.email_hash).toBe(OTHER_HASH);
  });

  it("a sale with a refund on record is held: its contact stays, and the result names the reason and the date it is removed", async () => {
    const captured = ago(100);
    db.tables.orders = [sale("s3", EMAIL_HASH, ago(100)), refund("s3", EMAIL_HASH)];
    db.tables.sale_contacts = [contact("s3", EMAIL_HASH, captured)];
    // The refund row is dated NOW, later than the capture: the reported date follows the later identity row.
    const until = new Date(NOW.getTime() + GLOBAL.retention.buyer_contact_days * DAY_MS).toISOString();

    await expect(eraseBuyerContact(EMAIL_HASH)).resolves.toEqual({
      erased_sales: 0,
      retained: [{ reason: "refund_or_adjustment_on_record", until }],
    });

    expect(contacts()).toHaveLength(1);
    expect(orders().find((o) => o.sale_id === "s3" && o.event_type === "sale")?.email_hash).toBe(EMAIL_HASH);
  });

  it("a failed identity-link update leaves the hash in place, so the retry completes the erasure", async () => {
    db.tables.orders = [sale("s4", EMAIL_HASH, ago(5))];
    db.tables.sale_contacts = [contact("s4", EMAIL_HASH, ago(5))];
    db.failNext = { table: "orders", op: "update" };

    await expect(eraseBuyerContact(EMAIL_HASH)).rejects.toBeInstanceOf(RetentionStoreError);
    expect(orders().find((o) => o.sale_id === "s4")?.email_hash).toBe(EMAIL_HASH);

    await expect(eraseBuyerContact(EMAIL_HASH)).resolves.toEqual({ erased_sales: 1, retained: [] });
    expect(orders().find((o) => o.sale_id === "s4")?.email_hash).toBeNull();
  });

  it("confirmation: an unknown token is not found; a pending request runs once; a repeat returns the stored result", async () => {
    db.tables.erasure_requests = [
      { id: "r1", email_hash: EMAIL_HASH, token_hash: TOKEN_HASH, status: "pending", requested_at: ago(1), expires_at: new Date(NOW.getTime() + 3 * 3_600_000).toISOString() },
    ];
    db.tables.orders = [sale("s5", EMAIL_HASH, ago(5))];
    db.tables.sale_contacts = [contact("s5", EMAIL_HASH, ago(5))];

    await expect(confirmErasureRequest("0".repeat(64), NOW)).resolves.toEqual({ kind: "not_found" });

    const first = await confirmErasureRequest(TOKEN_HASH, NOW);
    expect(first).toEqual({ kind: "completed", result: { erased_sales: 1, retained: [] } });
    expect(requests()[0]).toMatchObject({ status: "completed", result: { erased_sales: 1, retained: [] } });
    expect(contacts()).toHaveLength(0);

    await expect(confirmErasureRequest(TOKEN_HASH, NOW)).resolves.toEqual(first);
  });

  it("confirmation: a request past its expiry is marked expired and nothing is erased", async () => {
    db.tables.erasure_requests = [
      { id: "r2", email_hash: EMAIL_HASH, token_hash: TOKEN_HASH, status: "pending", requested_at: ago(2), expires_at: new Date(NOW.getTime() - 3_600_000).toISOString() },
    ];
    db.tables.orders = [sale("s6", EMAIL_HASH, ago(5))];
    db.tables.sale_contacts = [contact("s6", EMAIL_HASH, ago(5))];

    await expect(confirmErasureRequest(TOKEN_HASH, NOW)).resolves.toEqual({ kind: "expired" });
    expect(requests()[0]?.status).toBe("expired");
    expect(contacts()).toHaveLength(1);
  });

  it("creating a request stores only the token hash, with the configured confirmation TTL", async () => {
    await createErasureRequest(EMAIL_HASH, TOKEN_HASH, NOW);

    expect(requests()).toHaveLength(1);
    expect(requests()[0]).toMatchObject({ email_hash: EMAIL_HASH, token_hash: TOKEN_HASH, expires_at: new Date(NOW.getTime() + GLOBAL.retention.erasure_confirm_ttl_hours * 3_600_000).toISOString() });
    expect(Object.keys(requests()[0] ?? {})).not.toContain("token");
  });

  it("pending requests past the erasure deadline or their expiry are expired by the purge", async () => {
    db.tables.erasure_requests = [
      { id: "r3", email_hash: EMAIL_HASH, token_hash: "2".repeat(64), status: "pending", requested_at: ago(GLOBAL.retention.erasure_deadline_days + 1), expires_at: new Date(NOW.getTime() + DAY_MS).toISOString() },
      { id: "r4", email_hash: OTHER_HASH, token_hash: "3".repeat(64), status: "pending", requested_at: ago(1), expires_at: new Date(NOW.getTime() + DAY_MS).toISOString() },
    ];

    await expect(expireStaleErasureRequests(NOW)).resolves.toBe(1);
    expect(requests().map((r) => r.status)).toEqual(["expired", "pending"]);
  });

  it("without a configured store the retention job fails loud, not silently", async () => {
    vi.stubEnv("SUPABASE_URL", "");
    vi.stubEnv("SUPABASE_SECRET_KEY", "");

    await expect(purgeExpiredBuyerData(NOW)).rejects.toBeInstanceOf(RetentionStoreError);
  });
});
