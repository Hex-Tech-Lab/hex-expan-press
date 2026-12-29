// payments/src/sale_artifacts.ts against the real migration: the real client, with PGlite behind it instead of the database server.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { createClient } from "@supabase/supabase-js";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { CopyMark } from "../../../payments/src/buyer_copy.ts";
import { LINK_NOT_SENT, SaleArtifacts } from "../../../payments/src/sale_artifacts.ts";

const MIGRATION = readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../supabase/migrations/20261227030000_sale_artifacts.sql"), "utf8");
const ID = "00000000-0000-4000-8000-000000000001";
const HEX = (c: string) => c.repeat(64);
const SOLD = { provider: "whop", sale_id: "s1", product_id: ID, release_path: "release/x.pdf", release_sha256: HEX("c") };
const MARK: CopyMark = { code: HEX("a"), key_version: 1, placement_pages: [2, 9, 10], object_key: "sales/x/b.pdf", copy_sha256: HEX("b"), copy_bytes: 9, tier: "r2" };

let db: PGlite;
let broken = false;

/** Answers the few requests this class makes, the way the database server does. An unknown request fails the test. */
async function server(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = new URL(String(input));
  if (broken) return Response.json({ message: "database is down", code: "X", details: null, hint: null }, { status: 500 });
  const values: unknown[] = [];
  const where: string[] = [];
  for (const [column, filter] of url.searchParams) {
    if (column === "select" || column === "on_conflict" || column === "columns") continue;
    const list = /^in\.\((.*)\)$/.exec(filter);
    if (filter === "not.is.null") {
      where.push(`${column} is not null`);
      continue;
    }
    if (!list && !filter.startsWith("eq.")) throw new Error(`unknown filter ${filter}`);
    values.push(list ? list[1].split(",") : filter.slice(3));
    where.push(`${column} = ${list ? `any($${values.length})` : `$${values.length}`}`);
  }
  const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
  const columns = Object.keys(body);
  const params = columns.map((c) => values.push(body[c]));
  const picked = url.searchParams.get("select");
  try {
    if (init?.method === "GET") return Response.json((await db.query(`select ${picked} from public.sale_artifacts where ${where.join(" and ")}`, values)).rows);
    if (init?.method === "PATCH") {
      const set = columns.map((c, i) => `${c} = $${params[i]}`).join(", ");
      return Response.json((await db.query(`update public.sale_artifacts set ${set} where ${where.join(" and ")} returning ${picked}`, values)).rows);
    }
    const prefer = new Headers(init?.headers).get("prefer") ?? "";
    if (init?.method !== "POST" || !prefer.includes("resolution=ignore-duplicates")) throw new Error(`unknown request ${init?.method} ${prefer}`);
    const places = params.map((n) => `$${n}`).join(", ");
    await db.query(`insert into public.sale_artifacts (${columns.join(", ")}) values (${places}) on conflict (${url.searchParams.get("on_conflict")}) do nothing`, values);
    return new Response(null, { status: 201 });
  } catch (err) {
    return Response.json({ message: (err as Error).message, code: "P0001", details: null, hint: null }, { status: 400 });
  }
}

const rows = () => new SaleArtifacts(createClient("http://db.test", "k", { global: { fetch: server }, auth: { persistSession: false } }), AbortSignal.timeout(20_000));
const row = async () => (await db.query<Record<string, unknown>>("select * from public.sale_artifacts where sale_id = 's1'")).rows[0];

beforeAll(async () => {
  db = new PGlite();
  await db.exec("create role anon nologin; create role authenticated nologin; create role service_role nologin;");
  await db.exec(`create table public.products (id uuid primary key); create table public.download_events (id int); insert into public.products values ('${ID}');`);
  await db.exec(MIGRATION);
});
afterAll(() => db.close());
beforeEach(async () => {
  broken = false;
  await db.exec("delete from public.sale_artifacts");
  await rows().open(SOLD);
  await rows().open({ ...SOLD, sale_id: "other" });
});

describe("the row of a sale", () => {
  it("is written once: a repeated event keeps the file that was bought first", async () => {
    await rows().open({ ...SOLD, release_path: "release/new.pdf", release_sha256: HEX("d") });
    expect(await rows().read("whop", "s1")).toEqual({ ...SOLD, status: "pending", object_key: null, copy_sha256: null });
  });

  it("is not there for a sale of another provider", async () => {
    expect(await rows().read("paddle", "s1")).toBeNull();
  });

  it("goes from pending over failed to built, and the row next to it stays as it is", async () => {
    expect(await rows().recordFailed("whop", "s1", "wrong_sha", 3)).toBe("ok");
    expect(await row()).toMatchObject({ status: "failed", last_error: "wrong_sha", attempts: 3 });
    expect(await rows().recordMark("whop", "s1", MARK)).toBe("ok");
    expect(await rows().recordBuilt("whop", "s1", MARK.object_key, new Date("2026-12-27T09:00:00.123Z"))).toBe("ok");
    expect(await row()).toMatchObject({ code: MARK.code, placement_pages: MARK.placement_pages, status: "built", last_error: LINK_NOT_SENT, built_at: new Date("2026-12-27T09:00:00.123Z") });
    expect(await rows().read("whop", "other")).toMatchObject({ status: "pending", object_key: null });
  });

  it("counts the tries of every failed round, so that no two rounds look the same", async () => {
    for (const attempts of [5, 10, 15]) {
      await rows().recordFailed("whop", "s1", "tries_used_up", 5);
      expect(await rows().state("whop", "s1", { tableMayBeMissing: false })).toEqual({ status: "failed", attempts, last_error: "tries_used_up" });
    }
  });

  it("gives up its mark before it takes another one", async () => {
    await rows().recordMark("whop", "s1", MARK);
    const next = { ...MARK, code: HEX("e"), object_key: "sales/y/b.pdf" };
    await expect(rows().recordMark("whop", "s1", next)).rejects.toThrow(/could not be changed: code P0001$/);
    await rows().recordMark("whop", "s1", null);
    expect(await row()).toMatchObject({ code: null, key_version: null, placement_pages: null, object_key: null, copy_sha256: null, copy_bytes: null, tier: null });
    expect(await rows().recordMark("whop", "s1", next)).toBe("ok");
  });
});

describe("a row that is closed", () => {
  const writes: [string, () => Promise<unknown>][] = [
    ["mark", () => rows().recordMark("whop", "s1", MARK)],
    ["clear", () => rows().recordMark("whop", "s1", null)],
    ["built", () => rows().recordBuilt("whop", "s1", MARK.object_key, new Date())],
    ["failed", () => rows().recordFailed("whop", "s1", "wrong_sha", 1)],
  ];
  const makeBuilt = async () => {
    await rows().recordMark("whop", "s1", MARK);
    await rows().recordBuilt("whop", "s1", MARK.object_key, new Date());
  };

  it.each(writes)("purged: %s writes nothing and says so", async (_name, write) => {
    await db.exec("update public.sale_artifacts set status = 'purged', purged_at = now() where sale_id = 's1'");
    const before = await row();
    expect(await write()).toBe("purged");
    expect(await row()).toEqual(before);
  });

  it("built: a fault of sending is written beside it, and goes when the link is sent", async () => {
    await makeBuilt();
    const before = await row();
    expect(await rows().recordFailed("whop", "s1", "email_refused", 2)).toBe("ok");
    expect(await row()).toEqual({ ...before, last_error: "email_refused", attempts: 2 });
    await rows().recordSent("whop", "s1");
    expect(await row()).toEqual({ ...before, last_error: null, attempts: 2 });
  });

  it("built: says that its link is not sent, until it is", async () => {
    await makeBuilt();
    expect(await row()).toMatchObject({ status: "built", last_error: LINK_NOT_SENT });
    await rows().recordSent("whop", "s1");
    expect(await row()).toMatchObject({ status: "built", last_error: null });
  });

  it("sent: a late second run writes no fault on it", async () => {
    await makeBuilt();
    await rows().recordSent("whop", "s1");
    const before = await row();
    expect(await rows().recordFailed("whop", "s1", "no_contact", 2)).toBe("ok");
    expect(await row()).toEqual(before);
  });

  it("built with another copy: a late run is told so, and changes nothing", async () => {
    await makeBuilt();
    const before = await row();
    expect(await rows().recordBuilt("whop", "s1", "sales/late/b.pdf", new Date())).toBe("other_copy");
    expect(await row()).toEqual(before);
  });

  it("open with another copy: a late run does not call that one built", async () => {
    await rows().recordMark("whop", "s1", MARK);
    expect(await rows().recordBuilt("whop", "s1", "sales/late/b.pdf", new Date())).toBe("other_copy");
    expect(await row()).toMatchObject({ status: "pending", object_key: MARK.object_key });
  });

  it.each(writes.slice(0, 3))("built: %s changes nothing", async (_name, write) => {
    await makeBuilt();
    const before = await row();
    expect(await write()).toBe("ok");
    expect(await row()).toEqual(before);
  });

  it.each(writes)("missing: %s is an error", async (_name, write) => {
    await db.exec("delete from public.sale_artifacts");
    await expect(write()).rejects.toThrow(/missing/);
  });
});

it("a fault of the database is an error in every method", async () => {
  broken = true;
  await expect(rows().read("whop", "s1")).rejects.toThrow(/could not be read: code X$/);
  await expect(rows().open(SOLD)).rejects.toThrow(/could not be written: code X$/);
  await expect(rows().recordBuilt("whop", "s1", MARK.object_key, new Date())).rejects.toThrow(/could not be changed: code X$/);
});
