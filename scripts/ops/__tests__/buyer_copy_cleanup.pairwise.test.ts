// The daily clean-up of buyers' copies against every row of docs/testing/pairwise/buyer_copy_cleanup.model.txt, on the real migrations.
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { createClient } from "@supabase/supabase-js";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ gaps: vi.fn(), client: vi.fn(), store: vi.fn(), remove: vi.fn(), report: vi.fn() }));
vi.mock("../../../payments/src/supabase_admin.ts", () => ({ getSupabaseAdmin: h.client }));
vi.mock("../../../src/adapters/storage/buyer_copies.adapter.ts", () => ({ getBuyerCopiesAdapter: h.store }));
vi.mock("../../../payments/src/fault_reporter.ts", async (original) => ({ ...(await original<object>()), reportPaymentFault: h.report }));
vi.mock("../../../src/use_cases/billing/marking_setup.ts", () => ({ markingSetupGaps: h.gaps }));
import { markSaleRefunded } from "../../../payments/src/refund_mark.ts";
import { LINK_NOT_SENT } from "../../../payments/src/sale_artifacts.ts";
import { GLOBAL, WATERMARK_LIMITS } from "../../../payments/src/settings_registry.ts";
import { cleanUpBuyerCopies } from "../../../src/use_cases/billing/clean_up_buyer_copies.ts";

type Row = Record<"Status" | "Refund" | "Contact" | "Age" | "Closed" | "File" | "Store", string>;
const root = new URL("../../../", import.meta.url);
const [head, ...lines] = readFileSync(new URL("docs/testing/pairwise/buyer_copy_cleanup.rows.tsv", root), "utf8").trim().split(/\r?\n/).map((l) => l.split("\t"));
const cases = lines.map((line) => Object.fromEntries(line.map((value, i) => [head[i], value])) as Row);
const migration = (name: string) => readFileSync(new URL(`supabase/migrations/${name}`, root), "utf8");

const NOW = new Date("2027-12-27T01:00:00.000Z");
const MINUTE = 60_000;
const DAY = 86_400_000;
const { pending_alert_minutes: ALERT, file_retention_days: FILES, row_retention_days: ROWS } = GLOBAL.watermark;
const ago = (ms: number) => new Date(NOW.getTime() - ms).toISOString();
// Each age is just past its own limit.
const AGE: Record<string, number> = { fresh: (ALERT - 1) * MINUTE, past_alert: (ALERT + 1) * MINUTE, past_file: FILES * DAY + MINUTE, past_rows: ROWS * DAY + MINUTE };
const CLOSED: Record<string, number> = { today: DAY - MINUTE, yesterday: DAY };
const ID = "00000000-0000-4000-8000-000000000001";
const KEY = "sales/x/Book.pdf";
const FAULTS: Record<string, string> = { failed: "too_large", built_unsent: "email_refused", built_cut_off: LINK_NOT_SENT };
const statusOf = (r: Row) => (r.Status.startsWith("built") ? "built" : r.Status);

let db: PGlite;
/** The two requests the clean-up makes. Any other one fails the test. */
async function server(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = new URL(String(input));
  const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
  try {
    if (url.pathname === "/rest/v1/rpc/close_buyer_copies") {
      const args = Object.keys(body);
      const sql = `select public.close_buyer_copies(${args.map((a, i) => `${a} => $${i + 1}`).join(", ")}) as answer`;
      return Response.json((await db.query<{ answer: unknown }>(sql, Object.values(body))).rows[0].answer);
    }
    if (url.pathname !== "/rest/v1/sale_artifacts" || init?.method !== "PATCH") throw new Error(`unknown request ${init?.method} ${url.pathname}`);
    const eq = (name: string) => url.searchParams.get(name)?.replace(/^eq\./, "");
    await db.query("update public.sale_artifacts set object_deleted_at = $1 where provider = $2 and sale_id = $3 and status = $4", [body.object_deleted_at, eq("provider"), eq("sale_id"), eq("status")]);
    return new Response(null, { status: 204 });
  } catch (err) {
    return Response.json({ message: (err as Error).message, code: "P0001", details: null, hint: null }, { status: 400 });
  }
}
const connect = (fetch: typeof server) => createClient("http://db.test", "k", { global: { fetch }, auth: { persistSession: false } });

/** The key as the webhook writes it, so that the function and the webhook cannot drift apart. */
async function refundKey(id: string): Promise<string> {
  let key = "";
  const upsert = (row: { idempotency_key: string }) => ({ abortSignal: async () => ((key = row.idempotency_key), { error: null }) });
  await markSaleRefunded({ from: () => ({ upsert }) } as never, "whop", id, new AbortController().signal);
  return key;
}

async function sale(id: string, r: Row): Promise<void> {
  const purged = r.Status === "purged";
  const built = r.Status.startsWith("built");
  const named = r.File !== "none";
  const hex = Buffer.from(id).toString("hex").padEnd(64, "0");
  await db.query(
    `insert into public.sale_artifacts (provider, sale_id, product_id, release_path, release_sha256, status, last_error, created_at, built_at, purged_at,
       code, key_version, placement_pages, object_key, copy_sha256, copy_bytes, tier, object_deleted_at)
     values ('whop', $1, $2, 'release/Book.pdf', $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)`,
    [
      id, ID, hex, statusOf(r), FAULTS[r.Status] ?? null, ago(AGE[r.Age]), built ? ago(0) : null, purged ? ago(CLOSED[r.Closed]) : null,
      ...(named ? [hex, 1, [2, 9, 10], KEY, hex, 9, "r2"] : Array(7).fill(null)),
      r.File === "deleted" ? ago(0) : null,
    ],
  );
  if (r.Contact === "stored") await db.query("insert into public.sale_contacts values ('whop', $1)", [id]);
  if (r.Refund === "full") await db.query("insert into public.audit_log values ($1)", [await refundKey(id)]);
}

const OTHER: Row = { Status: "built", Refund: "none", Contact: "stored", Age: "past_alert", Closed: "not_yet", File: "there", Store: "ok" };
const rowOf = async (id: string) => (await db.query<{ status: string; object_deleted_at: Date | null }>("select status, object_deleted_at from public.sale_artifacts where sale_id = $1", [id])).rows[0];

beforeAll(async () => {
  db = new PGlite();
  await db.exec(`create role anon nologin; create role authenticated nologin; create role service_role nologin;
    create table public.products (id uuid primary key); insert into public.products values ('${ID}');
    create table public.download_events (sale_id text, event_type text, expires_at timestamptz);
    create table public.sale_contacts (provider text, sale_id text);
    create table public.audit_log (idempotency_key text unique);`);
  await db.exec(migration("20261227030000_sale_artifacts.sql"));
  // Twice, because a migration must be repeatable.
  for (const name of ["20261227120000_close_buyer_copies.sql", "20261227230000_copy_file_time.sql"]) for (let i = 0; i < 2; i++) await db.exec(migration(name));
});
afterAll(() => db.close());
beforeEach(async () => {
  vi.resetAllMocks();
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  GLOBAL.watermark.enabled = false;
  h.gaps.mockReturnValue([]);
  h.client.mockImplementation(async () => connect(server));
  h.store.mockReturnValue({ remove: h.remove });
  await db.exec("truncate public.sale_artifacts, public.sale_contacts, public.audit_log, public.download_events");
});

describe("clean up buyers' copies", () => {
  it.each(cases)("$Status, refund $Refund, contact $Contact, $Age, closed $Closed, file $File, store $Store", async (r) => {
    await sale("s1", r);
    // Somebody else's sale whose time is not over. Nothing may touch it.
    await sale("other", OTHER);
    if (r.Store === "fails") h.remove.mockRejectedValue(new Error("buyer copies: DELETE answered 503 Service Unavailable"));

    const closes = r.Status !== "purged" && (r.Refund === "full" || ((r.Age === "past_file" || r.Age === "past_rows") && (r.Contact === "gone" || r.Status === "built")));
    const closed = closes || r.Status === "purged";
    const deletesRow = closed && r.Age === "past_rows" && r.File !== "there" && r.Contact === "gone";
    const deletesFile = closed && r.File === "there";
    const waits = !closed && (r.Status === "failed" || r.Status === "built_unsent" || ((r.Status === "pending" || r.Status === "built_cut_off") && r.Age !== "fresh"));

    const run = cleanUpBuyerCopies(NOW);
    if (deletesFile && r.Store === "fails") await expect(run).rejects.toThrow("1 of 1 files could not be deleted: whop:s1");
    else {
      expect(await run).toEqual({ copies_closed: Number(closes), copy_files_deleted: Number(deletesFile), copy_rows_deleted: Number(deletesRow), copies_unfinished: Number(waits) });
    }
    expect(h.remove.mock.calls).toEqual(deletesFile ? [[KEY]] : []);
    const after = await rowOf("s1");
    if (deletesRow) expect(after).toBeUndefined();
    else {
      expect(after.status).toBe(closed ? "purged" : statusOf(r));
      expect(after.object_deleted_at !== null).toBe(r.File === "deleted" || (deletesFile && r.Closed === "yesterday" && r.Store === "ok"));
    }
    expect(h.report).toHaveBeenCalledTimes(Number(waits));
    if (waits) expect(h.report.mock.calls[0][0].message).toContain(`whop:s1 ${statusOf(r)}${FAULTS[r.Status] ? ` (${FAULTS[r.Status]})` : ""}`);
    expect((await rowOf("other")).status).toBe("built");
  });

  it.each([[1, "stored", 0], [0, "stored", 1], [1, "gone", 0], [0, "gone", 1]])("a link that works for %i more minutes, contact %s: %i copies past their time are closed", async (minutes, Contact, closed) => {
    await sale("s1", { ...OTHER, Contact, Age: "past_file" });
    await db.query("insert into public.download_events values ('s1', 'link_issued', $1)", [ago(-minutes * MINUTE)]);
    expect(await cleanUpBuyerCopies(NOW)).toMatchObject({ copies_closed: closed });
  });

  it("goes on after a file that cannot be deleted, and names it", async () => {
    const refunded = { ...OTHER, Refund: "full", Age: "fresh" };
    await sale("a", refunded);
    await sale("b", refunded);
    h.remove.mockRejectedValueOnce(new Error("no answer"));
    await expect(cleanUpBuyerCopies(NOW)).rejects.toThrow(/^buyer copies: 1 of 2 files could not be deleted: whop:[ab]$/);
    expect(h.remove).toHaveBeenCalledTimes(2);
  });

  it("stops at its deadline, and the files it did not reach count as not deleted", async () => {
    await sale("a", { ...OTHER, Refund: "full" });
    await sale("b", { ...OTHER, Refund: "full" });
    const start = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(start);
    h.remove.mockImplementation(async () => void clock.mockReturnValue(start + GLOBAL.watermark.job_budget_ms));
    await expect(cleanUpBuyerCopies(NOW)).rejects.toThrow("1 of 2 files could not be deleted");
    clock.mockRestore();
    expect(h.remove).toHaveBeenCalledTimes(1);
  });

  it("with the largest allowed settings, its last delete still ends when the daily job has to be done", async () => {
    const { job_budget_ms } = GLOBAL.watermark;
    GLOBAL.watermark.job_budget_ms = WATERMARK_LIMITS.job_budget_ms.max;
    await sale("a", { ...OTHER, Refund: "full" });
    await sale("b", { ...OTHER, Refund: "full" });
    const start = Date.now();
    const endBy = start + 290_000;
    // The purge before it took its longest time.
    const clock = vi.spyOn(Date, "now").mockReturnValue(start + 120_000);
    h.remove.mockImplementation(async () => void clock.mockReturnValue(endBy - 30_000));
    await expect(cleanUpBuyerCopies(NOW, endBy)).rejects.toThrow("1 of 2 files could not be deleted");
    clock.mockRestore();
    GLOBAL.watermark.job_budget_ms = job_budget_ms;
    expect(h.remove).toHaveBeenCalledTimes(1);
    expect((h.store.mock.calls[0]?.[0] as () => number)()).toBeLessThanOrEqual(30_000);
  });

  it("reports a waiting buyer also when the store is not set up", async () => {
    await sale("waits", { ...OTHER, Status: "failed", File: "none" });
    await sale("a", { ...OTHER, Refund: "full" });
    h.store.mockImplementation(() => { throw new Error("the store for buyer copies is not set up"); });
    await expect(cleanUpBuyerCopies(NOW)).rejects.toThrow("not set up");
    expect(h.report).toHaveBeenCalledTimes(1);
  });

  it("accepts a database without the function only while the switch is off", async () => {
    h.client.mockImplementation(async () => connect(async () => Response.json({ code: "PGRST202", message: "no such function", details: null, hint: null }, { status: 404 })));
    expect(await cleanUpBuyerCopies(NOW)).toEqual({ copies_closed: 0, copy_files_deleted: 0, copy_rows_deleted: 0, copies_unfinished: 0 });
    GLOBAL.watermark.enabled = true;
    await expect(cleanUpBuyerCopies(NOW)).rejects.toThrow("close_buyer_copies failed: code PGRST202");
  });

  it("names what the site lacks, only while the switch is on, and still does its work", async () => {
    h.gaps.mockReturnValue(["QSTASH_TOKEN is not set", "BUYER_MARK_KEY is missing"]);
    await cleanUpBuyerCopies(NOW);
    expect(h.report).not.toHaveBeenCalled();
    GLOBAL.watermark.enabled = true;
    await sale("a", { ...OTHER, Refund: "full" });
    expect(await cleanUpBuyerCopies(NOW)).toMatchObject({ copy_files_deleted: 1 });
    expect(h.report).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ message: expect.stringContaining("QSTASH_TOKEN is not set; BUYER_MARK_KEY is missing") }), expect.objectContaining({ tags: { path: "marking_setup" } }));
  });

  it("throws on any other database fault, and without a database client", async () => {
    h.client.mockImplementationOnce(async () => connect(async () => Response.json({ code: "42501", message: "permission denied", details: null, hint: null }, { status: 403 })));
    await expect(cleanUpBuyerCopies(NOW)).rejects.toThrow("close_buyer_copies failed: code 42501");
    h.client.mockResolvedValueOnce(null);
    await expect(cleanUpBuyerCopies(NOW)).rejects.toThrow("no database client");
  });

  it.each(["0, 1095, 60, now(), 9", "365, 364, 60, now(), 9", "365, 1095, 0, now(), 9", "365, 1095, 60, null, 9", "365, 1095, 60, now(), 0", "null, 1095, 60, now(), 9"])("the function refuses (%s)", async (args) => {
    await expect(db.query(`select public.close_buyer_copies(${args})`)).rejects.toThrow("every value must be above zero");
  });

  it("only the server may call the function", async () => {
    const may = async (role: string) => (await db.query<{ ok: boolean }>("select has_function_privilege($1, 'public.close_buyer_copies(integer,integer,integer,timestamptz,integer)', 'execute') as ok", [role])).rows[0].ok;
    expect([await may("anon"), await may("authenticated"), await may("service_role")]).toEqual([false, false, true]);
  });
});
