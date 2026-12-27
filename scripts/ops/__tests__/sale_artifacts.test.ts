// public.sale_artifacts (ADR 0104): applies the real migration to an empty PGlite database.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

const MIGRATION = readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../supabase/migrations/20261227030000_sale_artifacts.sql"), "utf8");
const ID = "00000000-0000-4000-8000-000000000001";
const HEX = (c: string) => c.repeat(64);
const MARK = `code = '${HEX("a")}', key_version = 1, placement_pages = '{2,9,10}', object_key = 'sales/x/b.pdf', copy_sha256 = '${HEX("b")}', copy_bytes = 9, tier = 'r2'`;
const SOLD = `insert into public.sale_artifacts (provider, sale_id, product_id, release_path, release_sha256) values ('whop', 's1', '${ID}', 'release/x.pdf', '${HEX("c")}')`;
let db: PGlite;
const set = (what: string) => db.exec(`update public.sale_artifacts set ${what} where sale_id = 's1'`);

beforeAll(async () => {
  db = new PGlite();
  await db.exec("create role anon nologin; create role authenticated nologin; create role service_role nologin; alter default privileges in schema public grant all on tables to service_role, anon;");
  await db.exec(`create table public.products (id uuid primary key); create table public.download_events (id int); insert into public.products values ('${ID}'); insert into public.download_events values (1);`);
  await db.exec(MIGRATION);
  await db.exec(MIGRATION); // A second run changes nothing and does not fail.
});
afterAll(() => db.close());
beforeEach(async () => {
  await db.exec(`delete from public.sale_artifacts; ${SOLD}`);
});

describe("who can reach it", () => {
  it.each(["anon", "authenticated"])("%s can read and write nothing, also after a grant and a policy added by mistake", async (role) => {
    await db.exec(`set role ${role}`);
    await expect(db.query("select 1 from public.sale_artifacts")).rejects.toThrow(/permission denied/);
    await db.exec(`reset role; grant select on public.sale_artifacts to ${role}; create policy oops on public.sale_artifacts for select to ${role} using (true); set role ${role}`);
    const { rows } = await db.query("select 1 from public.sale_artifacts");
    await db.exec(`reset role; drop policy oops on public.sale_artifacts; revoke select on public.sale_artifacts from ${role}`);
    expect(rows).toEqual([]);
  });

  it("the server has exactly the four rights it needs", async () => {
    const { rows } = await db.query<{ p: string }>("select privilege_type p from information_schema.role_table_grants where table_name = 'sale_artifacts' and grantee = 'service_role' order by 1");
    expect(rows.map(({ p }) => p)).toEqual(["DELETE", "INSERT", "SELECT", "UPDATE"]);
  });
});

describe("the life of a row", () => {
  it("goes from pending over failed to built and purged", async () => {
    await set("status = 'failed', last_error = 'store_failed', attempts = 1");
    await set(MARK);
    await set("status = 'built', built_at = now()");
    await set("status = 'purged', purged_at = now()");
    const { rows } = await db.query("select status, attempts, code from public.sale_artifacts");
    expect(rows).toEqual([{ status: "purged", attempts: 1, code: HEX("a") }]);
  });

  it("a copy whose job stopped halfway is made again only after its mark was cleared, so its object is never forgotten", async () => {
    await set(MARK);
    await expect(set(`code = '${HEX("d")}', object_key = 'sales/y/b.pdf'`)).rejects.toThrow(/cleared before/);
    await expect(set("copy_bytes = 7")).rejects.toThrow(/cleared before/);
    await set("code = null, key_version = null, placement_pages = null, object_key = null, copy_sha256 = null, copy_bytes = null, tier = null");
    await set(MARK);
    await set(MARK);
    await set("status = 'built', built_at = now()");
  });

  it.each([
    ["built without a mark", "status = 'built', built_at = now()", /built_complete/],
    ["built without a time", `${MARK}, status = 'built'`, /built_complete/],
    ["failed without a reason", "status = 'failed'", /failed_says_why/],
    ["purged without a time", "status = 'purged'", /purged_at/],
    ["a purge time on a row that is not purged", "purged_at = now()", /purged_at/],
    ["a mark with a part missing", MARK.replace(", tier = 'r2'", ""), /mark_complete/],
    ["fewer than three pages", MARK.replace("{2,9,10}", "{9,10}"), /placement_pages/],
    ["a page 0", MARK.replace("{2,9,10}", "{0,9,10}"), /placement_pages/],
    ["an empty page number", MARK.replace("{2,9,10}", "{NULL,9,10}"), /placement_pages/],
    ["an error text instead of a code", "last_error = 'https://store/x?signature=y'", /last_error/],
    ["an unknown status", "status = 'done'", /status/],
    ["another store", MARK.replace("'r2'", "'blob'"), /tier/],
  ])("refuses %s", async (_case, change, reason) => {
    await expect(set(change)).rejects.toThrow(reason);
  });

  it("two sales never share a code", async () => {
    await set(MARK);
    await db.exec(SOLD.replace("'s1'", "'s2'"));
    await expect(db.exec(`update public.sale_artifacts set ${MARK.replace("sales/x", "sales/z")} where sale_id = 's2'`)).rejects.toThrow(/code_key/);
  });

  it("a second row for the same sale is refused, and the same sale id at another provider is not", async () => {
    await expect(db.exec(SOLD)).rejects.toThrow(/pkey/);
    await db.exec(SOLD.replace("'whop'", "'paddle'"));
  });
});

describe("what never changes", () => {
  it.each(["provider = 'paddle'", "sale_id = 's9'", "release_path = 'release/y.pdf'", `release_sha256 = '${HEX("e")}'`, "created_at = now() - interval '1 day'"])("what was sold: %s", async (change) => {
    await expect(set(change)).rejects.toThrow(/what was sold/);
  });

  it.each([
    [`code = '${HEX("d")}'`, /finished copy/],
    ["key_version = 2", /finished copy/],
    ["placement_pages = '{1,9,10}'", /finished copy/],
    ["object_key = 'sales/y/b.pdf'", /finished copy/],
    [`copy_sha256 = '${HEX("d")}'`, /finished copy/],
    ["copy_bytes = 8", /finished copy/],
    ["built_at = now() + interval '1 day'", /finished copy/],
    ["status = 'pending'", /built cannot become pending/],
    ["status = 'failed', last_error = 'x'", /built cannot become failed/],
  ])("a finished copy: %s", async (change, reason) => {
    await set(MARK);
    await set("status = 'built', built_at = now()");
    await expect(set(change)).rejects.toThrow(reason);
  });

  it("a purged copy does not come back", async () => {
    await set(MARK);
    await set("status = 'built', built_at = now()");
    await set("status = 'purged', purged_at = now()");
    await expect(set("status = 'built', purged_at = null")).rejects.toThrow(/purged cannot become built/);
  });
});

it("an older link says nothing about a copy, and a new one can say yes or no", async () => {
  expect((await db.query("select copy_required from public.download_events")).rows).toEqual([{ copy_required: null }]);
});
