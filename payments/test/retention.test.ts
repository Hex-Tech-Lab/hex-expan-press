import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

// In-memory stand-in for the Supabase query builder: the rows the retention code reads and writes, nothing more.
type Row = Record<string, unknown>;
const db = vi.hoisted(() => ({
  tables: {} as Record<string, Row[]>,
  failNext: null as null | { table: string; op: "update" | "delete" | "insert" },
  /** Rows one response may carry, as a server row cap does. Supabase defaults to 1,000. */
  pageCap: 1000,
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
  let rangeSpec: { from: number; to: number } | null = null;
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
    // PostgREST serves at most 1,000 rows per response when no range is given, as on Supabase.
    if (rangeSpec) {
      const end = Math.min(rangeSpec.to + 1, rangeSpec.from + db.pageCap);
      return { data: matched.slice(rangeSpec.from, end), error: null, count: matched.length };
    }
    const page = matched.slice(0, Math.min(limitN ?? Infinity, db.pageCap));
    return { data: page, error: null, count: matched.length };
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
    gte: (col: string, value: string) => {
      preds.push((r) => typeof r[col] === "string" && (r[col] as string) >= value);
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
    order: () => api,
    range: (from: number, to: number) => {
      rangeSpec = { from, to };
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
    db.pageCap = 1000;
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

  it("purge holds a sale whose refund is still inside the window, and releases it once the refund has aged past the window", async () => {
    const window = GLOBAL.retention.buyer_contact_days;
    // Both sales were captured past the window. Sale A has a refund 100 days ago (inside the window): held.
    // Sale B's refund is past the window too: released in the same run.
    db.tables.sale_contacts = [contact("held", EMAIL_HASH, ago(window + 50)), contact("released", OTHER_HASH, ago(window + 50))];
    db.tables.orders = [
      sale("held", EMAIL_HASH, ago(window + 50)),
      refund("held", EMAIL_HASH),
      sale("released", OTHER_HASH, ago(window + 50)),
      { ...refund("released", OTHER_HASH), occurred_at: ago(window + 10) },
    ];
    db.tables.orders.find((o) => o.sale_id === "held" && o.event_type === "refund")!.occurred_at = ago(100);

    // Released sale: its contact and both its rows (the sale and its refund) are past the window, so both links clear.
    await expect(purgeExpiredBuyerData(NOW)).resolves.toEqual({ contacts_deleted: 1, order_links_cleared: 2 });
    expect(contacts().map((c) => c.sale_id)).toEqual(["held"]);
    expect(orders().find((o) => o.sale_id === "held" && o.event_type === "sale")?.email_hash).toBe(EMAIL_HASH);
    expect(orders().find((o) => o.sale_id === "released" && o.event_type === "sale")?.email_hash).toBeNull();

    // Once the held sale's refund has aged past the window, the next run releases it. Idempotent until then.
    await expect(purgeExpiredBuyerData(NOW)).resolves.toEqual({ contacts_deleted: 0, order_links_cleared: 0 });
    // 300 days on: the refund is 400 days old by then, past the 365-day window, so the held sale's contact and links clear.
    await expect(purgeExpiredBuyerData(new Date(NOW.getTime() + 300 * DAY_MS))).resolves.toEqual({ contacts_deleted: 1, order_links_cleared: 2 });
    expect(contacts()).toHaveLength(0);
  });

  it("a hold beyond the first 1,000 adjustment rows still keeps its contact (every read pages to the end)", async () => {
    const window = GLOBAL.retention.buyer_contact_days;
    // 1,050 in-window refunds on other sales come first; the held sale's refund is row 1,051, past the first page.
    const bulk = Array.from({ length: 1050 }, (_, i) => ({ ...refund(`bulk${i}`, OTHER_HASH), occurred_at: ago(10) }));
    db.tables.orders = [...bulk, sale("late", EMAIL_HASH, ago(window + 50)), { ...refund("late", EMAIL_HASH), occurred_at: ago(100) }];
    db.tables.sale_contacts = [contact("late", EMAIL_HASH, ago(window + 50))];

    await expect(purgeExpiredBuyerData(NOW)).resolves.toEqual({ contacts_deleted: 0, order_links_cleared: 0 });
    expect(contacts().map((c) => c.sale_id)).toEqual(["late"]);
  });

  it("a server cap below 1,000 rows does not skip a hold: the read advances by the rows returned", async () => {
    const window = GLOBAL.retention.buyer_contact_days;
    // The server answers at most 500 rows per response. The held refund is row 700: a read that advanced by 1,000
    // would skip rows 500 to 999 and purge the contact.
    db.pageCap = 500;
    const bulk = Array.from({ length: 700 }, (_, i) => ({ ...refund(`pad${i}`, OTHER_HASH), occurred_at: ago(10) }));
    const tail = Array.from({ length: 400 }, (_, i) => ({ ...refund(`tail${i}`, OTHER_HASH), occurred_at: ago(10) }));
    db.tables.orders = [...bulk, sale("late", EMAIL_HASH, ago(window + 50)), { ...refund("late", EMAIL_HASH), occurred_at: ago(100) }, ...tail];
    db.tables.sale_contacts = [contact("late", EMAIL_HASH, ago(window + 50))];

    await expect(purgeExpiredBuyerData(NOW)).resolves.toEqual({ contacts_deleted: 0, order_links_cleared: 0 });
    expect(contacts().map((c) => c.sale_id)).toEqual(["late"]);
  });

  it("a reversal inside the window holds the sale, as a refund does", async () => {
    const window = GLOBAL.retention.buyer_contact_days;
    db.tables.orders = [sale("rev", EMAIL_HASH, ago(window + 50)), { ...refund("rev", EMAIL_HASH), event_type: "refund_reversal", occurred_at: ago(100) }];
    db.tables.sale_contacts = [contact("rev", EMAIL_HASH, ago(window + 50))];

    await expect(purgeExpiredBuyerData(NOW)).resolves.toEqual({ contacts_deleted: 0, order_links_cleared: 0 });
    expect(contacts()).toHaveLength(1);
  });

  it("the purge deletes every expired contact, not just the first 1,000 (paged read on the contact table)", async () => {
    const window = GLOBAL.retention.buyer_contact_days;
    db.tables.sale_contacts = Array.from({ length: 1050 }, (_, i) => contact(`c${i}`, OTHER_HASH, ago(window + 50)));

    await expect(purgeExpiredBuyerData(NOW)).resolves.toEqual({ contacts_deleted: 1050, order_links_cleared: 0 });
    expect(contacts()).toHaveLength(0);
  });

  it("a failed contact delete is loud, keeps the contact, and the retry completes the purge", async () => {
    const window = GLOBAL.retention.buyer_contact_days;
    db.tables.sale_contacts = [contact("f1", EMAIL_HASH, ago(window + 50))];
    db.tables.orders = [sale("f1", EMAIL_HASH, ago(window + 50))];
    db.failNext = { table: "sale_contacts", op: "delete" };

    await expect(purgeExpiredBuyerData(NOW)).rejects.toBeInstanceOf(RetentionStoreError);
    expect(contacts()).toHaveLength(1);

    await expect(purgeExpiredBuyerData(NOW)).resolves.toEqual({ contacts_deleted: 1, order_links_cleared: 1 });
    expect(contacts()).toHaveLength(0);
  });

  it("a failed identity-link clear mid-purge leaves the link; the retry clears it without double-counting the contact", async () => {
    const window = GLOBAL.retention.buyer_contact_days;
    db.tables.sale_contacts = [contact("m1", EMAIL_HASH, ago(window + 50))];
    db.tables.orders = [sale("m1", EMAIL_HASH, ago(window + 50))];
    db.failNext = { table: "orders", op: "update" };

    await expect(purgeExpiredBuyerData(NOW)).rejects.toBeInstanceOf(RetentionStoreError);
    expect(contacts()).toHaveLength(0);
    expect(orders().find((o) => o.sale_id === "m1")?.email_hash).toBe(EMAIL_HASH);

    await expect(purgeExpiredBuyerData(NOW)).resolves.toEqual({ contacts_deleted: 0, order_links_cleared: 1 });
    expect(orders().find((o) => o.sale_id === "m1")?.email_hash).toBeNull();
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
