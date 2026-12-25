/**
 * Prints the REVIEW_CONTEXT block for a pull request: what a reviewer needs and cannot see in the changed files.
 * Everything is read from git at the given commits, so nobody has to remember it and it cannot be out of date.
 *
 *   pnpm exec tsx scripts/review/review_context.ts --base origin/main [--head HEAD] [--after 234,235] [--bundle context.md]
 *
 * Paste the block at the end of the pull request text and into the review prompt. Exit code 1: a line marked "!!" needs a fix first.
 * --bundle writes the block and the text of the unchanged files it names. Give that file to a reviewer that sees only the changed
 * files: in six such reviews (PRs #231 to #236) most follow-up questions ended with "I cannot see that file".
 */
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { posix } from "node:path";
import { pathToFileURL } from "node:url";

export interface Repo {
  /** Files changed between base and head, without deleted ones. */
  changed: string[];
  /** Every tracked file at head. */
  files: string[];
  read: (file: string) => string;
  /** The ledger lines at base and at head. */
  ledger: { base: string[]; head: string[] };
}
export interface TableFacts { file: string; uniques: string[] }
interface Block { lines: string[]; problems: number; /** Unchanged files to read, the most useful first. */ anchors: string[] }

/** Where a report leaves for Sentry and is cleaned. Needed as soon as the changed code reports anything. */
const REPORTING = ["web/sentry.server.config.ts", "src/infrastructure/fault_reporter.ts"];
const BUNDLE_MAX_CHARS = 250_000;

const LEDGER = "docs/agent_ledger.jsonl";
const CODE = /\.[cm]?tsx?$/;
const isTest = (file: string): boolean => /(^|\/)(__tests__|test|e2e)\/|\.(test|spec)\./.test(file);
const MIGRATION = /^supabase\/migrations\/.*\.sql$/;
const columns = (list: string): string => list.replace(/\s+/g, " ").split(",").map((c) => c.trim().replace(/"/g, "")).join(",");
const unique = (values: Iterable<string>): string[] => [...new Set(values)].sort();
const all = (text: string, pattern: RegExp): string[] => [...text.matchAll(pattern)].map((m) => m[1]);

/** The repo file an import points to, or undefined for a package. `@/` is the web app's own root. */
export function resolveImport(from: string, spec: string, files: ReadonlySet<string>): string | undefined {
  const target = spec.startsWith("@/") ? `web/${spec.slice(2)}` : spec.startsWith(".") ? posix.join(posix.dirname(from), spec) : undefined;
  if (target === undefined) return undefined;
  const stem = target.replace(/\.[cm]?js$/, "");
  return [target, stem, `${stem}.ts`, `${stem}.tsx`, `${stem}/index.ts`].find((f) => files.has(f));
}
export const importsOf = (text: string): string[] => all(text, /(?:\bfrom|\bimport|\bimport\()\s*["']([^"']+)["']/g);

/** Tables with their unique columns, and the last file that defines each function. Migrations are read in order. */
export function readMigrations(migrations: ReadonlyArray<{ file: string; sql: string }>): { tables: Map<string, TableFacts>; functions: Map<string, string> } {
  const tables = new Map<string, TableFacts>();
  const functions = new Map<string, string>();
  const add = (table: string, cols: string): void => { tables.get(table)?.uniques.push(columns(cols)); };
  for (const { file, sql: raw } of migrations) {
    const sql = raw.replace(/--[^\n]*/g, "").toLowerCase();
    for (const m of sql.matchAll(/create\s+table\s+(?:if\s+not\s+exists\s+)?(?:public\.)?"?(\w+)"?\s*\(([\s\S]*?)\n\s*\)\s*;/g)) {
      const [, table, body] = m;
      if (!tables.has(table)) tables.set(table, { file, uniques: [] });
      for (const line of body.split("\n")) {
        const whole = /(?:primary\s+key|unique)\s*\(([^)]*)\)/.exec(line);
        const single = /^\s*"?(\w+)"?\s[^(]*.*\b(?:primary\s+key|unique)\b/.exec(line);
        if (whole) add(table, whole[1]);
        else if (single) add(table, single[1]);
      }
    }
    for (const m of sql.matchAll(/create\s+unique\s+index\s+[^;]*?\bon\s+(?:only\s+)?(?:public\.)?"?(\w+)"?\s*(?:using\s+\w+\s*)?\(([^;]*?)\)\s*(where\b[^;]*)?;/g)) add(m[1], m[2] + (m[3] ? " (only some rows)" : ""));
    for (const m of sql.matchAll(/alter\s+table\s+(?:only\s+)?(?:if\s+exists\s+)?(?:public\.)?"?(\w+)"?[^;]*?\b(?:primary\s+key|unique)\s*\(([^)]*)\)/g)) add(m[1], m[2]);
    for (const m of sql.matchAll(/create\s+(?:or\s+replace\s+)?function\s+(?:public\.)?"?(\w+)"?\s*\(/g)) functions.set(m[1], file);
  }
  return { tables, functions };
}

/** Every `onConflict: "a,b"` with the table of its own query, which stands before it. */
export function conflictTargets(text: string): Array<{ table: string; target: string }> {
  return [...text.matchAll(/onConflict:\s*["']([^"']+)["']/g)].map((m) => ({
    table: all(text.slice(0, m.index), /\.from\(\s*["'](\w+)["']\s*\)/g).at(-1) ?? "?",
    target: columns(m[1]),
  }));
}

/** What the new ledger lines get wrong. The ledger only grows, at its end, and names every changed file. */
export function ledgerProblems({ changed, ledger }: Pick<Repo, "changed" | "ledger">): string[] {
  const { base, head } = ledger;
  if (base.some((line, i) => head[i] !== line)) return ["an old line was changed, or a new one stands between old ones (add at the end only)"];
  const added = head.slice(base.length);
  if (added.length === 0) return changed.length > 0 ? ["no entry for this change"] : [];
  const named = new Set<string>();
  for (const line of added) {
    try {
      const files: unknown = (JSON.parse(line) as { files?: unknown }).files;
      if (Array.isArray(files)) for (const f of files) named.add(String(f));
    } catch {
      return ["a new line is not valid JSON"];
    }
  }
  const missing = changed.filter((f) => !named.has(f));
  return missing.length > 0 ? [`changed files that no new entry names: ${missing.join(", ")}`] : [];
}

/** At most `max` items, then how many more there are: a cut list must never look complete. */
const short = (items: string[], max: number): string => items.slice(0, max).join(", ") + (items.length > max ? ` … and ${items.length - max} more` : "");

export function reviewContext(repo: Repo, about: { base: string; head: string; after: string[] }): Block {
  const files = new Set(repo.files);
  const changed = new Set(repo.changed);
  const code = repo.changed.filter((f) => CODE.test(f));
  const live = code.filter((f) => !isTest(f));
  const text = new Map(code.map((f) => [f, repo.read(f)]));
  const { tables, functions } = readMigrations(repo.files.filter((f) => MIGRATION.test(f)).sort().map((file) => ({ file, sql: repo.read(file) })));
  const lines = [`REVIEW_CONTEXT (made by scripts/review/review_context.ts)`, `- Commits: head ${about.head}, base ${about.base}`];
  let problems = 0;
  const say = (label: string, items: string[], max = 8): void => { if (items.length > 0) lines.push(`- ${label}: ${short(items, max)}`); };
  const warn = (line: string): void => { problems++; lines.push(`- !! ${line}`); };

  if (about.after.length > 0) lines.push(`- Merge order: after ${about.after.map((n) => `#${n}`).join(", ")}`);

  const callers = repo.files.filter((f) => CODE.test(f) && !isTest(f) && !changed.has(f))
    .filter((f) => importsOf(repo.read(f)).some((spec) => live.includes(resolveImport(f, spec, files) ?? "")));
  say("Unchanged callers of the changed code (read them)", callers);
  const usedFiles = unique(live.flatMap((f) => importsOf(text.get(f) ?? "").map((spec) => resolveImport(f, spec, files) ?? "")).filter((f) => f !== "" && !changed.has(f)));
  say("Unchanged files the changed code uses (read them)", usedFiles, 12);
  const reporting = live.some((f) => /\breportPaymentFault\b|\bSentry\./.test(text.get(f) ?? "")) ? REPORTING.filter((f) => files.has(f) && !changed.has(f)) : [];
  say("Reports go out through", unique(reporting.flatMap((f) => [f, ...importsOf(repo.read(f)).map((spec) => resolveImport(f, spec, files) ?? "")]).filter((f) => f !== "" && !changed.has(f))));

  say("Migrations in this change (apply before the code that needs them; ask whether they are applied)", repo.changed.filter((f) => MIGRATION.test(f)));
  const used = unique(live.flatMap((f) => all(text.get(f) ?? "", /\.from\(\s*["'](\w+)["']\s*\)/g)));
  say("Tables", used.filter((t) => tables.has(t)).map((t) => {
    const facts = tables.get(t) as TableFacts;
    return `${t} (${posix.basename(facts.file)}; unique: ${facts.uniques.join(" | ") || "none found"})`;
  }));
  const called = unique(live.flatMap((f) => all(text.get(f) ?? "", /\.rpc\(\s*["'](\w+)["']/g)));
  say("Database functions (last definition)", called.map((name) => `${name} (${posix.basename(functions.get(name) ?? "NOT FOUND in the migrations")})`));
  for (const name of called) if (!functions.has(name)) warn(`the code calls ${name}(), which no migration defines`);
  for (const f of live) for (const { table, target } of conflictTargets(text.get(f) ?? "")) {
    const facts = tables.get(table);
    if (facts && !facts.uniques.includes(target)) warn(`${f}: onConflict "${target}" on ${table} has no matching unique key over all rows (found: ${facts.uniques.join(" | ") || "none"})`);
  }

  say("Environment names read", unique(live.flatMap((f) => all(text.get(f) ?? "", /process\.env\.(\w+)/g))), 20);
  say("Changed tests", code.filter(isTest));
  if (live.length > 0 && !code.some(isTest)) lines.push("- No test file changed with this code.");
  for (const problem of ledgerProblems(repo)) warn(`ledger: ${problem}`);
  const sql = [...used.map((t) => tables.get(t)?.file), ...called.map((f) => functions.get(f))].filter((f): f is string => f !== undefined && !changed.has(f));
  const cleaners = reporting.flatMap((f) => importsOf(repo.read(f)).map((spec) => resolveImport(f, spec, files))).filter((f): f is string => f !== undefined && !changed.has(f));
  return { lines, problems, anchors: [...new Set([...callers, ...usedFiles, ...sql, ...reporting, ...cleaners])] };
}

/** The block and the full text of the unchanged files. What does not fit is named at the top, never dropped without a word. */
export function bundle({ lines, anchors }: Pick<Block, "lines" | "anchors">, read: Repo["read"], maxChars = BUNDLE_MAX_CHARS): string {
  const parts: string[] = [];
  const left: string[] = [];
  let size = 0;
  for (const file of anchors) {
    const part = `\n===== FILE ${file} (unchanged in this pull request) =====\n${read(file)}`;
    if (size + part.length > maxChars) left.push(file);
    else {
      parts.push(part);
      size += part.length;
    }
  }
  return [...lines, ...(left.length > 0 ? [`- Left out of this file for its size: ${left.join(", ")}`] : []), ...parts].join("\n");
}

export function parseArgs(argv: string[]): { base: string; head: string; after: string[]; bundle: string | undefined } {
  const value = (flag: string): string | undefined => {
    const at = argv.indexOf(flag);
    if (at === -1) return undefined;
    const next = argv[at + 1];
    if (next === undefined || next.startsWith("--")) throw new Error(`${flag} needs a value`);
    return next;
  };
  return { base: value("--base") ?? "origin/main", head: value("--head") ?? "HEAD", after: (value("--after") ?? "").split(",").filter((n) => n !== ""), bundle: value("--bundle") };
}

const git = (...args: string[]): string => execFileSync("git", args, { encoding: "utf8", maxBuffer: 1 << 28 });

/** Reads the repository at `head`, compared with where it left `base`. */
export function loadRepo(baseRef: string, headRef: string): { repo: Repo; base: string; head: string } {
  const head = git("rev-parse", `${headRef}^{commit}`).trim();
  const base = git("merge-base", baseRef, head).trim();
  const files = git("ls-tree", "-r", "--name-only", head).trim().split("\n");
  // One git call for all the text: a call per file would take minutes.
  const wanted = files.filter((f) => (CODE.test(f) || MIGRATION.test(f)));
  const out = execFileSync("git", ["cat-file", "--batch"], { input: wanted.map((f) => `${head}:${f}\n`).join(""), maxBuffer: 1 << 29 });
  const texts = new Map<string, string>();
  let at = 0;
  for (const f of wanted) {
    const end = out.indexOf(10, at);
    const size = Number(out.subarray(at, end).toString().split(" ")[2]);
    texts.set(f, out.subarray(end + 1, end + 1 + size).toString("utf8"));
    at = end + 1 + size + 1;
  }
  const ledgerAt = (sha: string): string[] => git("show", `${sha}:${LEDGER}`).split("\n").filter((l) => l !== "");
  return {
    base,
    head,
    repo: {
      changed: git("diff", "--name-only", "--diff-filter=d", base, head).trim().split("\n").filter((f) => f !== ""),
      files,
      read: (f) => texts.get(f) ?? "",
      ledger: { base: ledgerAt(base), head: ledgerAt(head) },
    },
  };
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = parseArgs(process.argv.slice(2));
  const { repo, base, head } = loadRepo(args.base, args.head);
  const block = reviewContext(repo, { base, head, after: args.after });
  console.log(block.lines.join("\n"));
  if (args.bundle !== undefined) writeFileSync(args.bundle, bundle(block, repo.read));
  process.exitCode = block.problems > 0 ? 1 : 0;
}
