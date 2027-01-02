// Runs migration 20270103090000 in-process (PGlite) on the real orders and sale_contacts columns it reads.
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { hashEmail } from "../../../../payments/src/provider";

const MIGRATION = readFileSync(new URL("../../../../supabase/migrations/20270103090000_marketing_optouts.sql", import.meta.url), "utf8");
const SCHEMA = `
  create role anon; create role authenticated; create role service_role;
  create table public.orders (provider text, sale_id text, event_type text, email_hash text, buyer_email_consent boolean, occurred_at timestamptz);
  create table public.sale_contacts (provider text, sale_id text, buyer_email text, email_hash text, primary key (provider, sale_id));
`;
const ANN = "ann@example.com";
const HASH = hashEmail(ANN);
const EARLIER = "2027-01-01T10:00:00Z";

let db: PGlite;
const order = async (sale: string, consent: boolean | null, at = EARLIER, email = ANN, type = "sale") => {
  await db.query("insert into public.orders values ('whop', $1, $2, $3, $4, $5)", [sale, type, hashEmail(email), consent, at]);
  await db.query("insert into public.sale_contacts values ('whop', $1, $2, $3) on conflict do nothing", [sale, email, hashEmail(email)]);
};
const unsubscribe = (hash: string | null) => db.query("select public.record_marketing_optout($1)", [hash]);
const recipients = async () => (await db.query<{ buyer_email: string }>("select buyer_email from public.marketing_recipients() order by 1")).rows.map((row) => row.buyer_email);
const stored = async () => (await db.query<{ email_hash: string }>("select email_hash from public.marketing_optouts")).rows.map((row) => row.email_hash);

beforeAll(async () => {
  db = new PGlite();
  await db.exec(SCHEMA);
  await db.exec(MIGRATION);
  await db.exec(MIGRATION); // safe to apply twice
});
afterAll(() => db.close());
beforeEach(() => db.exec("truncate public.orders, public.sale_contacts, public.marketing_optouts"));

describe("who gets news and offers", () => {
  it.each<[string, boolean | null, string[]]>([
    ["ticked", true, [ANN]],
    ["not ticked", false, []],
    ["no value reached us", null, []],
  ])("the box: %s", async (_case, consent, expected) => {
    await order("s1", consent);
    expect(await recipients()).toEqual(expected);
  });

  it("each address once, and a refund row is no consent", async () => {
    await order("s1", true);
    await order("s2", true);
    await order("s3", true, EARLIER, "joe@example.com", "refund");
    expect(await recipients()).toEqual([ANN]);
  });

  it("nobody after unsubscribing, whatever they bought before", async () => {
    await order("s1", true);
    await order("s2", true);
    await order("s3", true, EARLIER, "joe@example.com");
    await unsubscribe(HASH);
    expect(await recipients()).toEqual(["joe@example.com"]);
  });

  it("again after a later order with the box ticked, not after one without, and out again after a second time", async () => {
    await order("s1", true);
    await unsubscribe(HASH);
    await order("s2", false, "2099-01-01T00:00:00Z");
    expect(await recipients()).toEqual([]);
    await db.exec("update public.marketing_optouts set at = '2027-01-02'");
    await order("s3", true, "2027-01-03T00:00:00Z");
    expect(await recipients()).toEqual([ANN]);
    await db.exec("update public.orders set occurred_at = now() - interval '1 minute' where sale_id = 's3'");
    await unsubscribe(HASH);
    expect(await recipients()).toEqual([]);
  });
});

describe("what is stored", () => {
  it("only the hash, once, and it outlives the address and the order's link to it", async () => {
    await order("s1", true);
    await unsubscribe(HASH);
    await db.exec("delete from public.sale_contacts; update public.orders set email_hash = null");
    await unsubscribe(HASH);
    expect(await stored()).toEqual([HASH]);
  });

  it("nothing for an address we hold nothing about", async () => {
    await unsubscribe(hashEmail("stranger@example.com"));
    expect(await stored()).toEqual([]);
  });

  it.each([null, "", "ann@example.com", HASH.toUpperCase()])("refuses %s", async (hash) => {
    await expect(unsubscribe(hash)).rejects.toThrow(/sha256/);
  });

  it("the table is closed to everybody, the two functions to all but the server", async () => {
    const { rows } = await db.query<{ role: string; reads: boolean; writes: boolean; optout: boolean; list: boolean }>(`
      select r as role, has_table_privilege(r, 'public.marketing_optouts', 'select') as reads, has_table_privilege(r, 'public.marketing_optouts', 'insert') as writes,
        has_function_privilege(r, 'public.record_marketing_optout(text)', 'execute') as optout, has_function_privilege(r, 'public.marketing_recipients()', 'execute') as list
      from unnest(array['anon', 'authenticated', 'service_role']) r`);
    expect(rows).toEqual([
      { role: "anon", reads: false, writes: false, optout: false, list: false },
      { role: "authenticated", reads: false, writes: false, optout: false, list: false },
      { role: "service_role", reads: false, writes: false, optout: true, list: true },
    ]);
  });
});
