import { describe, expect, it } from "vitest";
import { bundle, conflictTargets, fileNames, importsOf, ledgerProblems, pairwiseSuites, parseArgs, readMigrations, resolveImport, reviewContext, type Repo } from "../review_context";

const SQL = `create table if not exists public.orders (
  id uuid primary key,
  provider text not null,
  sale_id text not null, -- unique (nothing)
  unique (provider, sale_id)
);
create unique index orders_mail on public.orders (email_hash) where email_hash is not null;
create or replace function public.book_sale(p uuid) returns void language sql as $$ select 1 $$;`;
const entry = (...files: string[]) => JSON.stringify({ files });

function repo(over: Partial<Repo> & { texts?: Record<string, string> } = {}): Repo {
  const texts: Record<string, string> = {
    "supabase/migrations/20260101000000_a.sql": SQL,
    "src/ledger.ts": `import { x } from "./money.ts"; import z from "zod"; sb.from("orders").upsert(r, { onConflict: "provider,sale_id" }); sb.rpc("book_sale"); process.env.SUPABASE_URL;`,
    "src/money.ts": "export const x = 1;",
    "web/app/page.tsx": `import { l } from "../../src/ledger";`,
    ...over.texts,
  };
  return { changed: ["src/ledger.ts"], files: Object.keys(texts), read: (f) => texts[f] ?? "", ledger: { base: ["{}"], head: ["{}", entry("src/ledger.ts")] }, ...over };
}
const about = { base: "b", head: "h", after: ["234"] };

describe("reviewContext", () => {
  it("names what the diff does not show", () => {
    const { lines, problems } = reviewContext(repo(), about);
    const text = lines.join("\n");
    expect(problems).toBe(0);
    expect(text).toContain("Merge order: after #234");
    expect(text).toMatch(/Unchanged callers.*web\/app\/page\.tsx/);
    expect(text).toMatch(/Unchanged files the changed code uses.*src\/money\.ts/);
    expect(text).toContain("orders (20260101000000_a.sql; unique: id | provider,sale_id | email_hash (only some rows))");
    expect(text).toContain("book_sale (20260101000000_a.sql)");
    expect(text).toContain("SUPABASE_URL");
    expect(text).toContain("No test file changed");
  });
  it.each([
    ["a conflict target without a key", `sb.from("orders").upsert(r, { onConflict: "sale_id" })`, /onConflict "sale_id" on orders has no matching/],
    ["a key that covers only some rows", `sb.from("orders").upsert(r, { onConflict: "email_hash" })`, /onConflict "email_hash" on orders has no matching/],
    ["a function that no migration defines", `sb.rpc("gone")`, /calls gone\(\)/],
  ])("warns about %s", (_name, code, message) => {
    const { lines, problems } = reviewContext(repo({ texts: { "src/ledger.ts": code } }), about);
    expect(problems).toBe(1);
    expect(lines.join("\n")).toMatch(message);
  });
  it("says how many items it left out", () => {
    const callers = Object.fromEntries(Array.from({ length: 11 }, (_, i) => [`src/c${i}.ts`, `import "./ledger";`]));
    expect(reviewContext(repo({ texts: callers }), about).lines.join("\n")).toContain("… and 4 more");
  });
});

describe("bundle", () => {
  it("holds the text of the unchanged files, the migration and the path of a report included", () => {
    const made = repo({ texts: {
      "src/ledger.ts": `import { x } from "./money.ts"; sb.from("orders"); reportPaymentFault(e);`,
      "web/sentry.server.config.ts": `import { scrub } from "./src/lib/scrub";`,
      "web/src/lib/scrub.ts": "export const scrub = 1;",
    } });
    const block = reviewContext(made, about);
    expect(block.anchors).toEqual(["web/app/page.tsx", "src/money.ts", "supabase/migrations/20260101000000_a.sql", "web/sentry.server.config.ts", "web/src/lib/scrub.ts"]);
    expect(block.lines.join("\n")).toMatch(/Reports go out through: web\/sentry\.server\.config\.ts, web\/src\/lib\/scrub\.ts/);
    expect(bundle(block, made.read)).toContain("===== FILE src/money.ts (unchanged in this pull request) =====\nexport const x = 1;");
  });
  it("names what it had to leave out", () => {
    const big = bundle({ lines: ["top"], anchors: ["a.ts", "b.ts", "c.ts"] }, () => "x".repeat(300), 900);
    expect(big.length).toBeLessThanOrEqual(900);
    expect(big).toContain("for its size: c.ts");
    expect(bundle({ lines: ["top"], anchors: ["big.ts"] }, () => "x".repeat(500), 100)).toBe("top\n- Left out of this file for its size: big.ts");
  });
});

describe("ledgerProblems", () => {
  const changed = ["a.ts", "docs/agent_ledger.jsonl"];
  it.each([
    ["nothing", { base: ["1"], head: ["1", entry("a.ts"), entry("docs/agent_ledger.jsonl")] }, 0],
    ["a file no entry names (PRs #209, #219, #220, #225, #226)", { base: ["1"], head: ["1", entry("a.ts")] }, 1],
    ["an entry between old lines (PR #225)", { base: ["1", "2"], head: ["1", entry(...changed), "2"] }, 1],
    ["no entry", { base: ["1"], head: ["1"] }, 1],
    ["a broken line", { base: ["1"], head: ["1", "{"] }, 1],
    ["an entry without a list", { base: ["1"], head: ["1", "{}"] }, 1],
  ])("reports %s", (_name, ledger, count) => expect(ledgerProblems({ changed, ledger })).toHaveLength(count));
});

describe("pairwiseSuites", () => {
  const SUITE = "web/__tests__/a.pairwise.test.ts";
  const SETTINGS = "payments/src/settings_registry.ts";
  const texts = {
    [SUITE]: `import { l } from "../../src/ledger"; import { G } from "../../payments/src/settings_registry"; readFileSync("docs/testing/pairwise/a.rows.tsv");`,
    [SETTINGS]: "export const G = 1;",
    "web/__tests__/b.pairwise.test.ts": `import { p } from "../app/page";`,
  };
  const entryWith = (over: { files?: string[]; note?: string }) => ({ base: ["{}"], head: ["{}", JSON.stringify({ files: [], note: "", ...over })] });
  const block = (over: Partial<Repo>) => reviewContext(repo({ texts, ...over }), about).lines.join("\n");
  it("names the suite whose code changed without it", () => {
    expect(pairwiseSuites(repo({ texts }))).toEqual({ suites: [SUITE], gaps: [`${SUITE} covers src/ledger.ts`] });
    expect(block({})).toMatch(/!! pairwise: .*a\.pairwise\.test\.ts covers src\/ledger\.ts/);
    expect(block({})).toContain(`- Pairwise suites for this code: ${SUITE}`);
  });
  it("sees an import made inside the suite", () => {
    expect(pairwiseSuites(repo({ texts: { [SUITE]: `const m = await import("../../src/ledger");` } })).gaps).toHaveLength(1);
  });
  it.each([
    ["the suite changed too", { changed: ["src/ledger.ts", SUITE] }],
    ["its rows changed too", { changed: ["src/ledger.ts", "docs/testing/pairwise/a.rows.tsv"] }],
    ["its .pict model changed too", { texts: { [SUITE]: `import "../../src/ledger"; read("a.pict");` }, changed: ["src/ledger.ts", "src/__tests__/a.pict"] }],
    ["the note gives the reason", { ledger: entryWith({ files: ["src/ledger.ts"], note: "Done. No pairwise factor changed: only a comment." }) }],
    ["other code changed", { changed: ["src/money.ts"] }],
  ])("reports no gap when %s", (_case, over: Parameters<typeof repo>[0]) => expect(pairwiseSuites(repo({ texts, ...over })).gaps).toEqual([]));
  it.each([
    ["a test result", entryWith({ note: "pairwise 3 files 97 passed" })],
    ["a file name", entryWith({ files: [SUITE] })],
    ["a reason given for another file", entryWith({ files: ["src/money.ts"], note: "No pairwise factor changed: only a comment." })],
    ["the phrase without a reason", entryWith({ files: ["src/ledger.ts"], note: "No pairwise factor changed." })],
    ["the phrase outside the note", entryWith({ files: ["No pairwise factor changed: x"] })],
    ["a broken line", { base: ["{}"], head: ["{}", "No pairwise factor changed: x {"] }],
  ])("does not take %s for the reason", (_case, ledger) => expect(pairwiseSuites(repo({ texts, ledger })).gaps).toHaveLength(1));
  it("does not take an old entry for the reason", () => {
    const { head } = entryWith({ files: ["src/ledger.ts"], note: "No pairwise factor changed: only a comment." });
    expect(pairwiseSuites(repo({ texts, ledger: { base: head, head } })).gaps).toHaveLength(1);
  });
  it("asks one question about a changed setting, and names no suite for it", () => {
    const text = block({ changed: [SETTINGS] });
    expect(text).toContain("- Settings changed: is one of them a pairwise factor?");
    expect(text).not.toMatch(/!! pairwise|Pairwise suites/);
  });
  it("says when changed code has no suite", () => {
    expect(block({ changed: ["src/money.ts"] })).toContain("- Pairwise suites for this code: none (");
  });
});

describe("the readers", () => {
  it("resolve imports of this repo only", () => {
    const files = new Set(["src/a.ts", "web/src/lib/b.tsx", "src/dir/index.ts"]);
    expect(resolveImport("src/x.ts", "./a.js", files)).toBe("src/a.ts");
    expect(resolveImport("web/app/x.ts", "@/src/lib/b", files)).toBe("web/src/lib/b.tsx");
    expect(resolveImport("src/x.ts", "./dir", files)).toBe("src/dir/index.ts");
    expect(resolveImport("src/x.ts", "zod", files)).toBeUndefined();
    expect(importsOf(`import a from "x"; import "y"; const z = await import("z");`)).toEqual(["x", "y", "z"]);
  });
  it("find keys added by a later migration, and the last definition of a function", () => {
    const { tables, functions } = readMigrations([
      { file: "1.sql", sql: SQL },
      { file: "2.sql", sql: "alter table public.orders add constraint k unique (sale_id);\ncreate function public.book_sale(q int) returns void language sql as $$ $$;" },
    ]);
    expect(tables.get("orders")?.uniques).toContain("sale_id");
    expect(functions.get("book_sale")).toBe("2.sql");
  });
  it("read keys however the statement is laid out, and skip function bodies", () => {
    const { tables } = readMigrations([
      { file: "1.sql", sql: `create table "public"."a" (id uuid primary key, n numeric(5,2) not null, k text unique, constraint u unique nulls not distinct (n, k));` },
      { file: "2.sql", sql: "/* create table public.no (id int primary key); */ create table b (\n x int,\n y int, primary\n key (x,\n y) ) ;" },
      { file: "3.sql", sql: "create function public.f() returns void language plpgsql as $x$ begin create table public.inner_one (id int primary key); end $x$;" },
      { file: "4.sql", sql: "create unique index concurrently if not exists i on only public.b using btree (lower(x), y) where y > 0;" },
    ]);
    expect([...tables.keys()]).toEqual(["a", "b"]);
    expect(tables.get("a")?.uniques).toEqual(["id", "k", "n,k"]);
    expect(tables.get("b")?.uniques).toEqual(["x,y", "lower(x),y (only some rows)"]);
  });
  it("read a key that a DO block or a new column adds (migration 20261116170055), and are not misled by a string", () => {
    const { tables } = readMigrations([
      { file: "1.sql", sql: "create table public.sends (sale_id text default 'a;$$b', provider text, note text default '$$');" },
      { file: "2.sql", sql: "do $$\nbegin\n  if not exists (select 1 from pg_constraint c where c.contype = 'p' and c.x in ('a', 'b')) then\n    alter table public.sends\n      add constraint sends_pkey primary key (provider, sale_id);\n  end if;\nend\n$$;" },
      { file: "3.sql", sql: "alter table public.sends add column if not exists ref text unique, add column plain text, add constraint c check (plain <> 'unique');" },
      { file: "4.sql", sql: "create unique index i on public.sends ((details->>'sale_id'), (details ->>  /* why */  'reason'));" },
    ]);
    expect(tables.get("sends")?.uniques).toEqual(["provider,sale_id", "ref", "(details->>'sale_id'),(details ->> 'reason')"]);
  });
  it("read a DO block that is written as a string, but no function body or language name", () => {
    const { tables } = readMigrations([
      { file: "1.sql", sql: "do 'begin create table public.a (id int primary key, t text default ''x;y''); end';" },
      { file: "2.sql", sql: "do language 'plpgsql' $x$ begin create table public.b (id int primary key); end $x$;" },
      { file: "3.sql", sql: "do language plpgsql E'begin\\ncreate table public.c (id int primary key, t text default \\'x\\'); end';" },
      { file: "4.sql", sql: "create function public.f() returns void language plpgsql as 'begin create table public.no (id int primary key); end';" },
    ]);
    expect([...tables].map(([name, { uniques }]) => `${name}:${uniques.join("|")}`)).toEqual(["a:id", "b:id", "c:id"]);
  });
  it("read file names with spaces and accents, and refuse a line break in one", () => {
    expect(fileNames("a b.ts\0é.ts\0")).toEqual(["a b.ts", "é.ts"]);
    expect(() => fileNames("a\nb.ts\0")).toThrow("line break");
  });
  it("accept the columns of a conflict target in any order", () => {
    const code = { "src/ledger.ts": `sb.from("orders").upsert(r, { onConflict: "sale_id, provider" })` };
    expect(reviewContext(repo({ texts: code }), about).problems).toBe(0);
  });
  it("tie a conflict target to its own query", () => {
    expect(conflictTargets(`const q = a.from("x"); const o = b.from("z").select(); q.upsert(r, { onConflict: "p" });`)).toEqual([{ table: "?", target: "p" }]);
    expect(conflictTargets(`a.from("x").select(); a.from("y").upsert(r, { onConflict: "p, q" })`)).toEqual([{ table: "y", target: "p,q" }]);
  });
  it("refuse a flag without its value", () => {
    expect(parseArgs(["--after", "1,2"])).toEqual({ base: "origin/main", head: "HEAD", after: ["1", "2"], bundle: undefined });
    expect(parseArgs(["--base=a", "--head", "b"])).toMatchObject({ base: "a", head: "b" });
    expect(() => parseArgs(["--base", "--head", "x"])).toThrow("--base needs a value");
    expect(() => parseArgs(["--base="])).toThrow("--base needs a value");
    for (const word of ["--bse=x", "main", "--"]) expect(() => parseArgs([word])).toThrow(`unknown argument: ${word}`);
  });
});
