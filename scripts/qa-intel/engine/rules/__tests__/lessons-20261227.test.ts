import { readFileSync } from "node:fs";
import { Project } from "ts-morph";
import { describe, expect, it } from "vitest";
import * as registered from "../index";
import { SqlAbsenceCheckWithoutLockRule as rule } from "../lessons-20261227";

const PATH = "supabase/migrations/20261227050000_x.sql";
const run = (sql: string, filePath = PATH) => rule.check({ filePath, ast: new Project({ useInMemoryFileSystem: true }).createSourceFile("file.ts", sql) });
const fn = (body: string, name = "public.f") => `create or replace function ${name}() returns void language plpgsql as $$ begin ${body} end $$;`;
const PURGE = "delete from public.contacts c where not exists (select 1 from public.orders o where o.h = c.h);";

describe("SqlAbsenceCheckWithoutLockRule (PR #277)", () => {
  it("is registered", () => expect(Object.values(registered)).toContain(rule));

  it.each([
    ["a delete", fn(PURGE), 1],
    ["an update", fn("update public.orders o set h = null where o.h is not null and not exists (select 1 from public.orders r where r.h = o.h);"), 1],
    ["a lock only in a comment", fn(`-- for update\n${PURGE}`), 1],
    ["two functions, one of them with a lock", fn(PURGE) + fn(`lock table public.orders in share mode; ${PURGE}`, "public.g"), 1],
    ["two functions without one", fn(PURGE) + fn(PURGE, "public.g"), 2],
    ["a named dollar quote", `create function public.f() returns void language sql as $body$ ${PURGE} $body$;`, 1],
  ])("flags %s", (_name, sql, count) => expect(run(sql)).toHaveLength(count));

  it.each([
    ["the race is stated", `-- No lock: a late row costs one expired link.\n${fn(PURGE)}`],
    ["the rows are locked", fn(`perform 1 from public.orders for update; ${PURGE}`)],
    ["an advisory lock is taken", fn(`perform pg_advisory_xact_lock(1); ${PURGE}`)],
    ["the check is in another statement", fn("if not exists (select 1 from public.t) then return; end if; delete from public.t where id = 1;")],
    ["nothing is changed", fn("perform 1 where not exists (select 1 from public.t);")],
    ["it is not a function", "drop table if exists public.t; delete from public.t where not exists (select 1 from public.u);"],
  ])("is silent when %s", (_name, sql) => expect(run(sql)).toEqual([]));

  it.each(["supabase/migrations/20261226000000_x.sql", "docs/20261227000000_x.sql"])("does not look at %s", (path) => expect(run(fn(PURGE), path)).toEqual([]));

  it("finds the purge as it is on main once its words about the race are gone, and not before", () => {
    const real = readFileSync(new URL("../../../../../supabase/migrations/20261223210000_sale_contacts.sql", import.meta.url), "utf8");
    expect(run(real)).toEqual([]);
    expect(run(real.replace(/No lock/g, "Note"))).toEqual([expect.objectContaining({ title: expect.stringContaining("public.purge_expired_sale_contacts changes public.sale_contacts") })]);
  });
});
