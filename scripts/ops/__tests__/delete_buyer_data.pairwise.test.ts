// A buyer's deletion request against every row of docs/testing/pairwise/buyer_data_deletion.model.txt: the real tool and the real ledger
// on the real migrations.
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { createClient } from "@supabase/supabase-js";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ client: vi.fn(), report: vi.fn() }));
vi.mock("../../../payments/src/supabase_admin.ts", () => ({ getSupabaseAdmin: h.client }));
vi.mock("../../../payments/src/fault_reporter.ts", async (original) => ({ ...(await original<object>()), reportPaymentFault: h.report }));
import { persistSaleContact, type SaleRecord } from "../../../payments/src/ledger.ts";
import { hashEmail } from "../../../payments/src/provider.ts";
import { GLOBAL } from "../../../payments/src/settings_registry.ts";
import { deleteBuyerData, runCli } from "../delete_buyer_data.ts";

type Row = Record<"Hold" | "Address" | "Hash" | "Copy" | "Delivery" | "Id" | "Second" | "Later" | "Mode", string>;
const root = new URL("../../../", import.meta.url);
const [head, ...lines] = readFileSync(new URL("docs/testing/pairwise/buyer_data_deletion.rows.tsv", root), "utf8").trim().split(/\r?\n/).map((l) => l.split("\t"));
const cases = lines.map((line) => Object.fromEntries(line.map((value, i) => [head[i], value])) as Row);
const migration = (name: string) => readFileSync(new URL(`supabase/migrations/${name}`, root), "utf8");

const REF = "abcdefghij";
const EMAIL = "buyer@example.test";
const HASH = hashEmail(EMAIL);
const DAY = 86_400_000;
const HOLD = GLOBAL.retention.deletion_hold_days;
const NOW = Date.now();
const ago = (days: number) => new Date(NOW - days * DAY).toISOString();
const PRODUCT = "00000000-0000-4000-8000-000000000001";
const HOLD_EVENTS: Record<string, string> = { refund_mark: "SALE_REFUNDED", part: "SALE_REFUND_PART", dispute: "SALE_DISPUTE_LOST", refused_event: "WEBHOOK_TERMINAL_REJECT", mark_past: "SALE_REFUNDED" };

let db: PGlite;
const text = async (sql: string, args: unknown[] = []) => (await db.query<Record<string, unknown>>(sql, args)).rows;

/** The requests of the tool and of persistSaleContact, as PostgREST answers them. Any other one fails the test. */
async function server(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = new URL(String(input));
  const at = `${init?.method} ${url.pathname}`;
  try {
    if (at === "POST /rest/v1/rpc/delete_buyer_data") {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      const sql = `select public.delete_buyer_data(${Object.keys(body).map((a, i) => `${a} => $${i + 1}`).join(", ")}) as answer`;
      return Response.json((await text(sql, Object.values(body)))[0].answer);
    }
    if (at === "GET /rest/v1/sale_contacts") {
      const eq = (name: string) => url.searchParams.get(name)?.replace(/^eq\./, "");
      return Response.json(await text("select buyer_email, email_hash from public.sale_contacts where provider = $1 and sale_id = $2", [eq("provider"), eq("sale_id")]));
    }
    if (at === "POST /rest/v1/sale_contacts") {
      const c = JSON.parse(String(init?.body)) as Record<string, string>;
      return Response.json(await text("insert into public.sale_contacts (provider, sale_id, buyer_email, email_hash) values ($1, $2, $3, $4) on conflict do nothing returning sale_id", [c.provider, c.sale_id, c.buyer_email, c.email_hash]));
    }
    throw new Error(`unknown request ${at}`);
  } catch (err) {
    return Response.json({ message: (err as Error).message, code: (err as { code?: string }).code ?? "P0001", details: null, hint: null }, { status: 400 });
  }
}

const event = (name: string, id: string, days: number, provider = "whop") =>
  db.query("insert into public.audit_log (event, details, at, idempotency_key) values ($1, $2, $3, $4)", [name, JSON.stringify({ provider, sale_id: id, ...(name === "WEBHOOK_TERMINAL_REJECT" ? { refund_id: "rf_1" } : {}) }), ago(days), name === "SALE_REFUNDED" ? `${name}:${provider}:${id}` : null]);

const order = (id: string, kind: string, days: number, hash: string | null = HASH, provider = "whop") =>
  db.query(
    `insert into public.orders (provider, sale_id, product_id, creator_id, amount_usd, creator_split_pct, creator_split_usd, our_split_usd, currency, event_type, email_hash, attribution_id, occurred_at)
     values ($1, $2, 'p1', 'c1', 9, 0, 0, 9, 'usd', $3, $4, 'book_1:click9', $5)`,
    [provider, id, kind, hash, ago(days)],
  );

/** One sale as the webhook and the marking job leave it. */
async function sale(id: string, r: Pick<Row, "Hold" | "Hash" | "Copy" | "Delivery">): Promise<void> {
  const soldDaysAgo = r.Hold === "mark_past" ? HOLD + 20 : 10;
  await order(id, "sale", soldDaysAgo, r.Hash === "order" ? HASH : null);
  await db.query("insert into public.sale_contacts (provider, sale_id, buyer_email, email_hash, captured_at) select 'whop', $1, $2, $3, $4 where $5", [id, EMAIL, HASH, ago(soldDaysAgo), r.Hash === "order" || r.Hash === "contact_only"]);
  if (r.Hold === "refund_row") await order(id, "refund", 5, r.Hash === "cleared" ? null : HASH);
  else if (r.Hold !== "none") await event(HOLD_EVENTS[r.Hold], id, r.Hold === "mark_past" ? HOLD + 5 : 5);
  await db.query("insert into public.delivery_sends (provider, sale_id, send_kind, state, link_ciphertext) values ('whop', $1, 'link', $2, $3)", [id, r.Delivery === "sent" ? "sent" : "claimed", r.Delivery === "sent" ? null : "v2:secret"]);
  if (r.Delivery === "sent") await event("DELIVERY_LINK_SENT", id, soldDaysAgo);
  const hex = Buffer.from(id).toString("hex").padEnd(64, "0");
  await db.query("insert into public.download_events (sale_id, product_id, token_hash, event_type, expires_at) values ($1, $2, $3, 'link_issued', $4)", [id, PRODUCT, hex, new Date(NOW + 5 * DAY).toISOString()]);
  if (r.Copy === "none") return;
  const made = r.Copy !== "pending";
  await db.query(
    `insert into public.sale_artifacts (provider, sale_id, product_id, release_path, release_sha256, status, built_at, purged_at, code, key_version, placement_pages, object_key, copy_sha256, copy_bytes, tier)
     values ('whop', $1, $2, 'release/Book.pdf', $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
    [id, PRODUCT, hex, r.Copy, made ? ago(9) : null, r.Copy === "purged" ? ago(1) : null, ...(made ? [hex, 1, [2, 9, 10], `sales/${id}/Book.pdf`, hex, 9, "r2"] : Array(7).fill(null))],
  );
}

const SECONDS: Record<string, Pick<Row, "Hold" | "Hash" | "Copy" | "Delivery">> = {
  free: { Hold: "none", Hash: "order", Copy: "built", Delivery: "sent" },
  held: { Hold: "refund_row", Hash: "order", Copy: "built", Delivery: "sent" },
  owed: { Hold: "none", Hash: "order", Copy: "pending", Delivery: "unfinished" },
};

const stateOf = (r: Row): string => {
  if (r.Hold !== "none" && r.Hold !== "mark_past") return "held";
  if (r.Delivery === "unfinished" && r.Hold === "none") return "owed";
  return r.Id === "shared" ? "shared" : "free";
};

/** Everything that leads from one sale to its buyer, or lets the buyer in. */
async function traces(id: string) {
  const [row] = await text(
    `select (select count(*)::int from public.sale_contacts where sale_id = $1) as contacts,
       (select count(*)::int from public.orders where provider = 'whop' and sale_id = $1 and email_hash is not null) as hashes,
       (select count(*)::int from public.orders where provider = 'whop' and sale_id = $1 and attribution_id <> 'book_1') as clicks,
       (select count(*)::int from public.delivery_sends where sale_id = $1 and (link_ciphertext is not null or state = 'claimed')) as messages,
       (select count(*)::int from public.download_events where sale_id = $1 and expires_at > now()) as links,
       (select status from public.sale_artifacts where sale_id = $1) as copy,
       (select count(*)::int from public.audit_log where event = 'BUYER_DATA_DELETED' and details ->> 'sale_id' = $1) as lines`,
    [id],
  );
  return row;
}
const everything = async () => {
  const tables = ["sale_contacts", "orders", "delivery_sends", "download_events", "sale_artifacts", "audit_log"];
  return Promise.all(tables.map((t) => text(`select to_jsonb(t) - 'id' as row from public.${t} t order by 1`)));
};

/** Answers the tool's questions in order, and keeps what it shows. */
async function run(mode: string, answers = ["yes", EMAIL, "delete"], saleId = "s1") {
  const shown: string[] = [];
  const asked: Array<[string, boolean | undefined]> = [];
  const args = { provider: "whop", saleId, ...(mode === "apply" ? { apply: true, database: REF } : { apply: false }) };
  const error = await deleteBuyerData(args, async (q, hidden) => (asked.push([q, hidden]), answers[asked.length - 1]), (line) => void shown.push(line)).then(() => null, (err: Error) => err.message);
  return { text: shown.join("\n"), asked, error };
}

beforeAll(async () => {
  db = new PGlite();
  await db.exec(`create role anon nologin; create role authenticated nologin; create role service_role nologin;
    create schema auth; create schema storage;
    create function auth.role() returns text language sql as $$ select current_user::text $$;
    create function auth.uid() returns uuid language sql as $$ select null::uuid $$;
    create table storage.buckets (id text primary key, name text, public boolean);
    create table public.creator_users (user_id uuid, creator_id uuid);
    create table public.products (id uuid primary key); insert into public.products values ('${PRODUCT}');
    create table public.marketing_consents (id uuid primary key default gen_random_uuid(), email text not null, decision text not null, at timestamptz not null default now());
    create table public.audit_log (id bigint generated always as identity primary key, at timestamptz not null default now(), event text not null, details jsonb not null default '{}', idempotency_key text unique);`);
  for (const name of [
    "20260927000200_orders_ledger.sql", "20261003000200_orders_refund_reversal.sql", "20261015120000_download_events.sql", "20261018120000_download_events_link_expiry_check.sql",
    "20261019180000_download_events_generation_key.sql", "20261116170055_delivery_single_send_guard.sql", "20261118120000_delivery_claim_link.sql", "20261223210000_sale_contacts.sql",
    "20261227030000_sale_artifacts.sql", "20261227050000_unlink_expired_buyers.sql", "20261227120000_close_buyer_copies.sql", "20261227160000_hold_lost_disputes.sql",
    "20261227210000_delete_buyer_data.sql", "20261227230000_copy_file_time.sql", "20261229090000_hold_only_for_money_back.sql", "20261229090100_sale_artifacts_download_index.sql",
    "20261229100000_delete_buyer_data_every_row.sql",
  ]) await db.exec(migration(name));
}, 60_000);
afterAll(() => db.close());
beforeEach(async () => {
  vi.resetAllMocks();
  vi.stubEnv("SUPABASE_URL", `https://${REF}.supabase.co`);
  h.client.mockImplementation(async () => createClient("http://db.test", "k", { global: { fetch: server }, auth: { persistSession: false } }));
  await db.exec("truncate public.sale_artifacts, public.sale_contacts, public.audit_log, public.orders, public.delivery_sends, public.download_events, public.marketing_consents");
});

const GONE = { contacts: 0, hashes: 0, clicks: 0, messages: 0, links: 0, lines: 1 };

describe("a buyer asks for deletion", () => {
  it("the table reaches every state", () => {
    expect(new Set(cases.filter((r) => r.Address === "same" && r.Mode === "apply").map(stateOf))).toEqual(new Set(["free", "held", "owed", "shared"]));
  });

  it.each(cases.map((r) => [Object.values(r).join(" "), r] as const))("%s", async (_name, r) => {
    await sale("s1", r);
    if (r.Second !== "none") await sale("s2", SECONDS[r.Second]);
    if (r.Id === "shared") await order("s1", "sale", 3, "f".repeat(64), "paddle");
    // Somebody else's sale. Nothing may touch it.
    await order("s3", "sale", 10, "e".repeat(64));
    const before = await everything();

    const { text: shown, error, asked } = await run(r.Mode, ["yes", r.Address === "same" ? EMAIL : "other@example.test", "delete"]);
    expect(asked[1][1]).toBe(true);
    expect(shown + error).not.toContain("@example.test");

    const state = stateOf(r);
    const anyFree = state === "free" || r.Second === "free";
    if (r.Hash === "cleared") {
      expect(await everything()).toEqual(before);
      expect(error).toContain("has no address any more");
      return;
    }
    if (r.Address === "other" || r.Mode === "dry" || !anyFree) {
      expect(await everything()).toEqual(before);
      if (r.Address === "other") expect(error).toContain("was not made with that address");
      else if (r.Mode === "dry") expect([error, shown]).toEqual([null, expect.stringContaining("nothing was changed")]);
      else expect(error).toContain("no sale can be deleted now");
      return;
    }
    expect(error).toBeNull();
    for (const [id, free, copy] of [["s1", state === "free", r.Copy], ["s2", r.Second === "free", "built"]] as const) {
      const now = await traces(id);
      if (free) expect(now).toEqual({ ...GONE, copy: copy === "none" ? null : "purged" });
      else if (id === "s1" || r.Second !== "none") expect(now).toMatchObject({ contacts: id === "s1" && r.Hash === "refund_only" ? 0 : 1, links: 1, lines: 0 });
    }
    expect(await traces("s3")).toMatchObject({ hashes: 1, clicks: 1, lines: 0 });

    // The deletion outlives whatever the provider sends next.
    if (r.Later === "contact") {
      const booked = { provider: "whop", sale_id: "s1", ts: ago(1) } as SaleRecord;
      expect(await persistSaleContact({ sale: booked, buyerEmail: EMAIL })).toBe(state === "free" ? "expired" : "unchanged");
      expect(h.report).not.toHaveBeenCalled();
    }
    if (r.Later === "refund" && r.Hold !== "refund_row") await order("s1", "refund", 0);
    if (state === "free") expect(await traces("s1")).toMatchObject(GONE);
  });
});

describe("what the pairs cannot show", () => {
  const FREE = SECONDS.free;

  it("the date told to the buyer is the day on which a second run deletes a held sale, not before", async () => {
    await sale("s1", SECONDS.held);
    // Saved after the refund, and the buyer bought again: neither moves the date.
    await db.query("update public.sale_contacts set captured_at = $1", [ago(1)]);
    await sale("s2", SECONDS.owed);
    const stateAt = async (at: number) => {
      const [{ answer }] = await text("select public.delete_buyer_data('whop', 's1', $1, $2, 'me', null, $3) as answer", [HASH, HOLD, new Date(at).toISOString()]);
      return (answer as { sales: Array<{ state: string; held_until: string }> }).sales[0];
    };
    const until = Date.parse(ago(5)) + HOLD * DAY;
    expect(await stateAt(NOW)).toMatchObject({ state: "held" });
    expect(Date.parse((await stateAt(NOW)).held_until)).toBe(until);
    expect((await stateAt(until)).state).toBe("held");
    expect((await stateAt(until + 1000)).state).toBe("free");
  });

  describe("only the refund row holds the coded address", () => {
    beforeEach(() => sale("s1", { ...SECONDS.held, Hash: "refund_only" }));

    it("the sale is held, and named with its day, whichever sale of the buyer is asked for", async () => {
      await sale("s2", FREE);
      const { text: shown, error } = await run("apply", undefined, "s2");
      expect(error).toBeNull();
      expect(shown).toContain("For s1 I keep your address until");
      expect(await traces("s1")).toMatchObject({ hashes: 1, clicks: 2, lines: 0 });
      expect(await traces("s2")).toMatchObject(GONE);
    });

    it("once the hold is over, every row of the sale is cleared", async () => {
      await db.query("update public.orders set occurred_at = $1 where event_type = 'refund'", [ago(HOLD + 1)]);
      expect((await run("apply")).error).toBeNull();
      expect(await traces("s1")).toMatchObject(GONE);
    });
  });

  it("refuses a transaction that would not see a deletion it waited for", async () => {
    await sale("s1", FREE);
    await db.exec("begin isolation level repeatable read");
    try {
      await expect(text("select public.buyer_data_deleted('whop', 's1')")).rejects.toThrow("needs READ COMMITTED");
    } finally {
      await db.exec("rollback");
    }
  });

  it.each([
    ["one more sale became free", async () => sale("s2", SECONDS.free)],
    ["the confirmed sale was refunded", async () => event("SALE_REFUNDED", "s1", 0)],
  ])("deletes nothing when, after the yes, %s", async (_name, change) => {
    await sale("s1", FREE);
    let before: unknown;
    const answers = ["yes", EMAIL, "delete"];
    const error = await deleteBuyerData({ provider: "whop", saleId: "s1", apply: true, database: REF }, async () => {
      const answer = answers.shift() ?? "";
      if (answer === "delete") {
        await change();
        before = await everything();
      }
      return answer;
    }, () => undefined).then(() => null, (err: Error) => err.message);
    expect(error).toContain("have changed since you confirmed them");
    expect(await everything()).toEqual(before);
  });

  it("takes the locks of the sales in one order, whichever sale is named", async () => {
    await sale("s1", FREE);
    await sale("s2", FREE);
    // Each lock leaves a line, in the order in which it is taken.
    await db.exec("create table public.lock_order (n bigint generated always as identity, sale_id text)");
    const [{ body }] = await text("select pg_get_functiondef('public.buyer_data_deleted'::regproc) as body");
    await db.exec(String(body).replace("  perform pg_catalog.pg_advisory_xact_lock", "  insert into public.lock_order (sale_id) values (p_sale_id);\n  perform pg_catalog.pg_advisory_xact_lock"));
    try {
      await text("select public.delete_buyer_data('whop', 's2', $1, $2, 'me', null)", [HASH, HOLD]);
      expect((await text("select sale_id from public.lock_order order by n")).map((r) => r.sale_id)).toEqual(["s1", "s2"]);
    } finally {
      await db.exec(String(body));
      await db.exec("drop table public.lock_order");
    }
  });

  it("a second run says that it is already done, and changes nothing", async () => {
    await sale("s1", FREE);
    await run("apply");
    const before = await everything();
    expect((await run("apply")).text).toMatch(/is already deleted.*run this again with one of those sale ids/);
    expect(await everything()).toEqual(before);
  });

  it("the audit line names who ran it and holds no address", async () => {
    await sale("s1", FREE);
    await run("apply");
    const [{ details }] = await text("select details from public.audit_log where event = 'BUYER_DATA_DELETED'");
    expect(details).toEqual({ provider: "whop", sale_id: "s1", by: expect.stringMatching(/./) });
  });

  it("a refund booked after the deletion keeps its money and loses the link to the buyer", async () => {
    await sale("s1", FREE);
    await run("apply");
    await order("s1", "refund", 0);
    expect(await text("select amount_usd::float as usd, email_hash, attribution_id from public.orders where event_type = 'refund'")).toEqual([{ usd: 9, email_hash: null, attribution_id: "book_1" }]);
  });

  it.each([
    ["opt_in", true],
    ["opt_out", false],
  ])("tells the operator about a marketing sign-up: latest answer %s", async (latest, told) => {
    await sale("s1", FREE);
    await db.query("insert into public.marketing_consents (email, decision, at) values ('Buyer@Example.test', $1, $2), ('buyer@example.test', $3, $4)", [latest === "opt_in" ? "opt_out" : "opt_in", ago(9), latest, ago(1)]);
    expect((await run("dry")).text.includes("signed up for marketing")).toBe(told);
    // The draft for the buyer says it too, or "I have deleted your email address" would promise more than was done.
    expect((await run("apply")).text.includes("signed up for my book news")).toBe(told);
  });

  it.each([
    ["not confirmed", ["no"], "the request is not confirmed", 1],
    ["not an address", ["yes", "buyer"], "that is not an email address", 2],
    ["not deleted after the plan", ["yes", EMAIL, "yes"], "not confirmed. Nothing was changed", 3],
  ])("stops when %s", async (_name, answers, message, questions) => {
    await sale("s1", FREE);
    const before = await everything();
    const { error, asked } = await run("apply", answers);
    expect(error).toContain(message);
    expect(asked).toHaveLength(questions);
    expect(await everything()).toEqual(before);
  });

  it("the draft names what happened to each sale and who keeps records", async () => {
    await sale("s1", FREE);
    await sale("s2", SECONDS.held);
    await sale("s4", SECONDS.owed);
    const { text: shown } = await run("apply");
    const draft = shown.slice(shown.indexOf("Draft answer"));
    expect(draft).toContain("for: s1.");
    const kept = "until three years after we file the tax return for the year they belong to";
    expect(readFileSync(new URL("web/public/books/legal/privacy.html", root), "utf8")).toContain(kept);
    expect(draft).toContain(`(date, book, amount and country) without your address ${kept.replace("we file", "I file").replace("they belong", "it belongs")}`);
    expect(draft).toContain("carries a hidden code that leads to this sale record. I keep that code for 1095 days after the sale.");
    expect(draft).toContain("30 days after each was sent");
    expect(draft).toContain("My link service keeps technical data of clicks");
    expect(draft).toContain("For s2 I keep your address until");
    expect(draft).toContain("I will look at your request again then, and write to you.");
    expect(draft).toMatch(/TO DO, put it in your calendar: after .* run this again with whop s2\./);
    expect(draft).toContain("For s4 you have not received your book yet");
    expect(draft).toContain("Whop processed your payment");
  });

  it("the code is kept at least as long as the address", async () => {
    vi.spyOn(GLOBAL.watermark, "row_retention_days", "get").mockReturnValue(30);
    await sale("s1", FREE);
    expect((await run("apply")).text).toContain("I keep that code for 1095 days after the sale.");
  });

  it("a request that must wait changes nothing, and still gives the answer and the day", async () => {
    await sale("s1", SECONDS.held);
    const before = await everything();
    const { text: shown, error } = await run("apply");
    expect(error).toContain("no sale can be deleted now");
    expect(shown).toContain("For s1 I keep your address until");
    expect(shown).not.toContain("I have deleted");
    expect(shown).toMatch(/TO DO, put it in your calendar: after .* run this again with whop s1\./);
    expect(await everything()).toEqual(before);
  });

  it.each(["none", "pending"])("the draft does not speak of a hidden code when the copy is %s", async (Copy) => {
    await sale("s1", { ...FREE, Copy });
    expect((await run("apply")).text).not.toContain("hidden code");
  });

  it.each([
    ["an unknown sale", async () => undefined, "no whop sale s1"],
    ["a database fault", async () => void h.client.mockResolvedValue(createClient("http://db.test", "k", { global: { fetch: async () => Response.json({ code: "08006", message: "down" }, { status: 400 }) } })), "the sales could not be read"],
    ["no database key", async () => void h.client.mockResolvedValue(null), "SUPABASE_SECRET_KEY is not set"],
    ["no database address", async () => void vi.stubEnv("SUPABASE_URL", "x"), "SUPABASE_URL is not a Supabase project address"],
  ])("refuses %s", async (_name, prepare, message) => {
    await prepare();
    expect((await run("dry")).error).toContain(message);
  });

  it("refuses another database than the one named, and wrong arguments", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(await runCli(["whop", "s1", "--apply", "--database", "zzz"], async () => "yes")).toBe(1);
    expect(err).toHaveBeenLastCalledWith(expect.stringContaining("--database zzz is not the configured database"));
    expect(await runCli(["whop"])).toBe(2);
  });
});
