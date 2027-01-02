// Runs migration 20270103090000 in-process (PGlite) on the real orders and sale_contacts columns it reads.
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { hashEmail } from "../../../../payments/src/provider";

const MIGRATION = readFileSync(new URL("../../../../supabase/migrations/20270103090000_marketing_optouts.sql", import.meta.url), "utf8");
const SCHEMA = `
  create role anon; create role authenticated; create role service_role;
  create table public.orders (provider text, sale_id text, email_hash text, buyer_email_consent boolean);
  create table public.sale_contacts (provider text, sale_id text, buyer_email text, email_hash text, primary key (provider, sale_id));
`;
const ANN = "ann@example.com";
const HASH = hashEmail(ANN);

let db: PGlite;
const order = async (sale: string) => {
  await db.query("insert into public.orders (provider, sale_id, email_hash) values ('whop', $1, $2)", [sale, HASH]);
  await db.query("insert into public.sale_contacts values ('whop', $1, $2, $3)", [sale, ANN, HASH]);
};
const unsubscribe = (hash: string | null) => db.query("select public.record_marketing_optout($1)", [hash]);
const stored = async () => (await db.query<{ email_hash: string }>("select email_hash from public.marketing_optouts")).rows.map((row) => row.email_hash);

beforeAll(async () => {
  db = new PGlite();
  await db.exec(SCHEMA);
  await db.exec(MIGRATION);
  await db.exec(MIGRATION); // safe to apply twice
});
afterAll(() => db.close());
beforeEach(() => db.exec("truncate public.orders, public.sale_contacts, public.marketing_optouts"));

describe("what is stored", () => {
  it("only the hash, once, and it outlives the address and the order's link to it", async () => {
    await order("s1");
    await unsubscribe(HASH);
    await db.exec("delete from public.sale_contacts; update public.orders set email_hash = null; update public.marketing_optouts set at = '2027-01-02'");
    await unsubscribe(HASH);
    expect(await stored()).toEqual([HASH]);
    expect((await db.query("select * from public.marketing_optouts")).fields.map((field) => field.name)).toEqual(["email_hash", "at"]);
    expect((await db.query("select 1 from public.marketing_optouts where at > '2027-01-02'")).rows).toHaveLength(1); // the latest time
  });

  it("nothing for an address we hold nothing about", async () => {
    await unsubscribe(hashEmail("stranger@example.com"));
    expect(await stored()).toEqual([]);
  });

  it.each([null, "", "ann@example.com", HASH.toUpperCase()])("refuses %s", async (hash) => {
    await expect(unsubscribe(hash)).rejects.toThrow(/sha256/);
  });

  it("the table is closed to everybody, the function to all but the server", async () => {
    const { rows } = await db.query<{ role: string; reads: boolean; writes: boolean; optout: boolean }>(`
      select r as role, has_table_privilege(r, 'public.marketing_optouts', 'select') as reads, has_table_privilege(r, 'public.marketing_optouts', 'insert') as writes,
        has_function_privilege(r, 'public.record_marketing_optout(text)', 'execute') as optout
      from unnest(array['anon', 'authenticated', 'service_role']) r`);
    expect(rows).toEqual([
      { role: "anon", reads: false, writes: false, optout: false },
      { role: "authenticated", reads: false, writes: false, optout: false },
      { role: "service_role", reads: false, writes: false, optout: true },
    ]);
  });
});
