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
    ["a lock only in a block comment", fn(`/* for update */ ${PURGE}`), 1],
    ["a lock only in a message", fn(`raise notice 'locked for update'; ${PURGE}`), 1],
    ["a policy for update", fn(`create policy p on public.t for update using (true); ${PURGE}`), 1],
    ["a string with -- or ; before the check", fn("update public.o set a = '--', b = 'x;y' where not exists (select 1 from public.x);"), 1],
    ["a note that decides nothing", fn(`-- TODO: no lock yet\n${PURGE}`), 1],
    ["a note without a reason", fn(`-- No lock on orders.\n${PURGE}`), 1],
    ["a note in a string", fn(`raise notice '\n-- No lock: a late row costs nothing\n'; ${PURGE}`), 1],
    ["a note without a reason, with the schema", fn(`-- No lock on public.orders.\n${PURGE}`), 1],
    ["a lock in a dollar string", fn(`raise notice $m$locked for update$m$; ${PURGE}`), 1],
    ["a note in a dollar string", fn(`raise notice $m$\n-- No lock: a late row costs nothing\n$m$; ${PURGE}`), 1],
    ["a policy with a ; in a dollar string", fn(`create policy p on public.t using (x = $q$; for update$q$); ${PURGE}`), 1],
    ["a check in a with", fn("with gone as (select 1 from public.c where not exists (select 1 from public.o)) delete from public.c using gone;"), 1],
    ["rows that are skipped", fn(`perform 1 from public.orders for update skip locked; ${PURGE}`), 1],
    ["a table mode that lets writers in", fn(`lock table public.orders in row exclusive mode; ${PURGE}`), 1],
    ["a note with two words", fn(`-- No lock: not needed\n${PURGE}`), 1],
    ["a lock that is only tried", fn(`perform pg_try_advisory_xact_lock(1); ${PURGE}`), 1],
    ["a function in a do block with a note on something else", `do -- No lock: a note on the tmp table\n$$ begin delete from public.tmp; ${fn(PURGE).replaceAll("$$", "$b$")} end $$;`, 1],
    ["a note in a name", fn(`select 1 as "-- No lock: a late row costs nothing"; ${PURGE}`), 1],
    ["a function after a note with block comment signs", `${fn(`-- No lock: a late row costs nothing /* x */ /* y\n${PURGE}`)}\n${fn(PURGE, "public.g")}`, 1],
    ["a note in a block comment", fn(`/* -- No lock: a late row costs nothing */ ${PURGE}`), 1],
    ["a note for another function", fn(`-- No lock: a late row costs nothing.\n${PURGE}`) + fn(PURGE, "public.g"), 1],
    ["a note before another function", `-- No lock: a late row costs nothing.\n${fn(PURGE)}${fn(PURGE, "public.g")}`, 1],
    ["a named dollar quote", `create function public.f() returns void language sql as $body$ ${PURGE} $body$;`, 1],
  ])("flags %s", (_name, sql, count) => expect(run(sql)).toHaveLength(count));

  it.each([
    ["the race is stated", `-- No lock: a late row costs one expired link.\n${fn(PURGE)}`],
    ["the rows are locked", fn(`perform 1 from public.orders for update; ${PURGE}`)],
    ["a shared advisory lock is taken", fn(`perform pg_advisory_xact_lock_shared(1); ${PURGE}`)],
    ["a table is locked", fn(`lock table public.orders in share mode; ${PURGE}`)],
    ["an advisory lock is taken", fn(`perform pg_advisory_xact_lock(1); ${PURGE}`)],
    ["the check is in another statement", fn("if not exists (select 1 from public.t) then return; end if; delete from public.t where id = 1;")],
    ["a with has its check in another statement", fn("with g as (select 1) select 1 from g; perform 1 where not exists (select 1 from public.u); delete from public.t where id = 1;")],
    ["nothing is changed", fn("perform 1 where not exists (select 1 from public.t);")],
    ["it is not a function", "drop table if exists public.t; delete from public.t where not exists (select 1 from public.u);"],
  ])("is silent when %s", (_name, sql) => expect(run(sql)).toEqual([]));

  it.each([
    ["a comment", "-- create function public.old() returns void\n"],
    ["a function in another language", "create function public.c_fn() returns void language c as 'lib', 'sym';\n"],
  ])("names the right function after %s", (_name, before) => expect(run(before + fn(PURGE)).map((f) => f.title)).toEqual([expect.stringMatching(/^public\.f changes/)]));

  it.each(["supabase/migrations/20261226000000_x.sql", "docs/20261227000000_x.sql"])("does not look at %s", (path) => expect(run(fn(PURGE), path)).toEqual([]));

  it("finds the purge as it is on main once its words about the race are gone, and not before", () => {
    const real = readFileSync(new URL("../../../../../supabase/migrations/20261227050000_unlink_expired_buyers.sql", import.meta.url), "utf8");
    expect(run(real)).toEqual([]);
    expect(run(real.replace(/No lock/g, "Note"))).toEqual([expect.objectContaining({ title: expect.stringContaining("public.purge_expired_sale_contacts changes public.sale_contacts") })]);
  });
});
