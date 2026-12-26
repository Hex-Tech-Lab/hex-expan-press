import { Project } from "ts-morph";
import { describe, expect, it } from "vitest";
import type { Rule } from "../../domain/Rule";
import * as registered from "../index";
import * as lessons from "../lessons-20261225";

function run(rule: Rule, code: string, filePath = "src/example.ts") {
  const ast = new Project({ useInMemoryFileSystem: true }).createSourceFile("file.ts", code);
  return rule.check({ filePath, ast });
}

describe("lessons-20261225: production registration", () => {
  it("registers every rule, each with its own name", () => {
    const rules = Object.values(lessons).filter((value) => typeof value === "object") as Rule[];
    expect(rules).toHaveLength(4);
    expect(new Set(rules.map((rule) => rule.name)).size).toBe(4);
    for (const rule of rules) expect(Object.values(registered)).toContain(rule);
  });
});

describe("ErrorTextDecidesStatusRule (PR #235)", () => {
  const rule = lessons.ErrorTextDecidesStatusRule;
  it.each([
    ["the old e-sign fault code", 'let status: number; if (typed) { status = err.httpStatus; } else if (message.includes("validation failed")) { status = 400; } else { status = 500; }'],
    ["an answer object", 'if (err instanceof Error && err.message.startsWith("bad")) return Response.json({}, { status: 422 });'],
    ["a returned number", "function f(err: Error) { if (/not found/.test(err.message)) return 404; return 500; }"],
    ["a conditional", 'const status = err.message.includes("x") ? 400 : 500;'],
    ["an answer object in a conditional", 'return e.message.includes("x") ? Response.json({}, { status: 400 }) : next();'],
    ["the else branch", 'if (e.message.includes("x")) { retry(); } else { status = 400; }'],
    ["a message in lower case", 'if (e.message.toLowerCase().includes("x")) { status = 400; }'],
    ["an optional message", 'if (e?.message?.includes("x")) { status = 400; }'],
  ])("flags %s", (_name, code) => expect(run(rule, code)).toHaveLength(1));
  it.each([
    ["the class decides", "if (err instanceof WebhookValidationError) { status = err.httpStatus; }"],
    ["the text only decides whether to rethrow", 'if (e.message.startsWith("launch blocked")) throw e;'],
    ["the text is not an error message", 'if (body.includes("x")) { status = 400; }'],
    ["the number is not a status", 'if (e.message.includes("x")) { delayMs = 500; }'],
    ["the status belongs to a check inside", 'if (e.message.includes("x")) { if (typed) { status = 400; } }'],
    ["the else belongs to another condition", 'if (e.message.includes("x")) { retry(); } else if (typed) { status = 400; }'],
    ["a plain call", 'if (check("x")) { status = 400; }'],
    ["another method of the message", 'if (e.message.trim()) { status = 400; }'],
  ])("does not flag when %s", (_name, code) => expect(run(rule, code)).toHaveLength(0));
  it("does not read tests", () => expect(run(rule, 'if (e.message.includes("x")) status = 400;', "src/__tests__/a.test.ts")).toHaveLength(0));
});

describe("StoredFileOverwriteRule (PR #235)", () => {
  const rule = lessons.StoredFileOverwriteRule;
  it.each([
    ["the header", 'await fetch(url, { headers: { ...headers, "x-upsert": "true" } });'],
    ["the header in capitals", 'await fetch(url, { headers: { "X-Upsert": "TRUE" } });'],
    ["the client option", 'await sb.storage.from("b").upload(path, bytes, { contentType: "x", upsert: true });'],
  ])("flags %s", (_name, code) => expect(run(rule, code)).toHaveLength(1));
  it.each([
    ["the header says false", 'await fetch(url, { headers: { "x-upsert": "false" } });'],
    ["upsert is false", "await b.upload(path, bytes, { upsert: false });"],
    ["it is another call", "configure({ upsert: true });"],
    ["the value is short-hand", "const o = { upsert };"],
  ])("does not flag when %s", (_name, code) => expect(run(rule, code)).toHaveLength(0));
  it("does not read tests", () => expect(run(rule, 'const h = { "x-upsert": "true" };', "src/a.test.ts")).toHaveLength(0));
});

describe("LatestRowWithoutActorRule (PR #226)", () => {
  const rule = lessons.LatestRowWithoutActorRule;
  const query = (filters: string, tail = "") => `const r = await sb.from("consents").select("typed_name")${filters}.order("signed_at", { ascending: false }).limit(1)${tail};`;
  it("flags the newest consent of a book", () => {
    const found = run(rule, query('.eq("product_id", p).eq("kind", "C1")'));
    expect(found).toHaveLength(1);
    expect(found[0].title).toContain("signed_by");
  });
  it.each([
    ["a column with a similar name", query('.eq("signed_by_admin", a)')],
    ["everybody but one person", query('.neq("signed_by", user)')],
    ["several persons", query('.in("signed_by", users)')],
    ["a filter that excludes the person", query('.filter("signed_by", "neq", user)')],
    ["match() on a column with a similar name", query(".match({ signed_by_admin: a })")],
  ])("is not misled by %s", (_name, code) => expect(run(rule, code)).toHaveLength(1));
  it.each([
    ["the person is named", query('.eq("product_id", p).eq("signed_by", user)')],
    ["the person is named after limit()", query("", '.eq("signed_by", user)')],
    ["filter() names the person", query('.filter("signed_by", "eq", user)')],
    ["match() names the person", query(".match({ signed_by: user })")],
    ["the table is not about a person", 'sb.from("orders").select("x").order("signed_at").limit(1);'],
    ["the table name is a built-in word", 'sb.from("constructor").select("x").order("signed_at").limit(1);'],
    ["the order is only a steady pick", 'sb.from("consents").select("id").eq("external_ref", e).order("id").limit(1);'],
    ["there is no order", 'sb.from("consents").select("x").limit(1);'],
    ["more rows are read", 'sb.from("consents").select("x").order("signed_at").limit(10);'],
    ["limit is a plain function", "limit(1);"],
    ["the chain starts elsewhere", "query.order(column).limit(1);"],
  ])("does not flag when %s", (_name, code) => expect(run(rule, code)).toHaveLength(0));
  it("does not read tests", () => expect(run(rule, query(""), "src/a.test.ts")).toHaveLength(0));
});

describe("ApiTableNotReadyRule (PRs #204, #232)", () => {
  const rule = lessons.ApiTableNotReadyRule;
  const path = "supabase/migrations/20261230000000_x.sql";
  const table = "create table if not exists public.t (id uuid primary key);\n";
  const grant = "grant select, insert on table public.t to service_role;\n";
  const reload = "notify pgrst, 'reload schema';\n";
  it.each([
    ["no reload", table + grant, 1],
    ["no grant", table + reload, 1],
    ["neither", table, 2],
    ["a reload only in a comment", `${table}${grant}-- ${reload}`, 1],
    ["a grant to someone else", `${table}grant select on public.t to authenticated;\n${reload}`, 1],
    ["a quoted schema", 'create table "public"."t" (id uuid);', 2],
    ["a new column", "alter table public.t add column note text;", 1],
    ["a dropped column", "alter table public.t drop column note;", 1],
    ["a renamed column", "alter table public.t rename column a to b;", 1],
    ["a dropped table", "drop table if exists public.t;", 1],
    ["a table without its schema", "create table if not exists t (id uuid);", 2],
    ["a table with spaces around the dot", "create table if not exists public . t (id uuid);", 2],
    ["a table made in a DO block inside another", "do $a$ begin do $b$ begin create table public.t (id uuid); end $b$; end $a$;", 2],
    ["a table made in a DO block", "do $$ begin create table public.t (id uuid); end $$;", 2],
    ["a table made in a DO block that names its language", "do language plpgsql $$ begin create table public.t (id uuid); end $$;", 2],
    ["a table made in a DO block that names its language in double quotes", 'do language "plpgsql" $$ begin create table public.t (id uuid); end $$;', 2],
    ["a grant and a reload only inside a function", `${table}create function public.f() returns void language plpgsql as $x$ begin ${grant}${reload} end $x$;`, 2],
    ["a grant and a reload only inside a string", `${table}comment on table public.t is 'later: ${grant.trim()} notify pgrst, ''reload schema''';`, 2],
    ["a table after a string with $$", `comment on schema public is 'costs $$';\n${table}comment on schema public is 'more $$';`, 2],
    ["a grant on a table with a longer name", `${table}grant select on public.t_old to service_role;\n${reload}`, 1],
    ["a new view", "create or replace view public.v as select 1;", 1],
  ])("flags %s", (_name, sql, count) => expect(run(rule, sql, path)).toHaveLength(count));
  it.each([
    ["both are there", table + grant + reload, path],
    ["both are there with a quoted schema", 'create table "public"."t" (id uuid);\ngrant select on table "public"."t" to service_role;\n' + reload, path],
    ["the table is only named in a function body", "create or replace function public.f() returns void language plpgsql as $x$ begin execute 'x'; create table public.t (id int); end $x$;", path],
    ["the grant covers all tables", `${table}grant select on all tables in schema public to service_role;\n${reload}`, path],
    ["a grant names several tables without a schema", `${table}grant select on other, t to service_role;\n${reload}`, path],
    ["the grant and the reload are in a DO block", `${table}do $$ begin ${grant}${reload} end $$;`, path],
    ["the reload is an escape string", `${table}${grant}notify pgrst, E'reload schema';`, path],
    ["the table is in another schema", 'create table private.t (id uuid); create table "private"."u" (id uuid);', path],
    ["the table is in another schema and may exist", 'create table if not exists private.t (id uuid); create table if not exists private . u (id uuid);', path],
    ["only an index is dropped", "drop index if exists public.i;", path],
    ["only a function is replaced", "create or replace function public.f() returns int language sql as $$ select 1 $$;", path],
    ["the migration was applied before the rule", table, "supabase/migrations/20261101000000_x.sql"],
    ["it is not a migration", table, "docs/x.sql"],
  ])("does not flag when %s", (_name, sql, file) => expect(run(rule, sql, file)).toHaveLength(0));
});
