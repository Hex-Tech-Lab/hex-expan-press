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
import { Node, Project, SyntaxKind } from "ts-morph";
import { executedSql } from "../qa-intel/engine/rules/lessons-20261201";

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
/** Files whose text can be shown. An import may also point to a style sheet, JSON or plain JavaScript. */
const TEXT = /\.([cm]?[jt]sx?|json|css|sql)$/;
const isTest = (file: string): boolean => /(^|\/)(__tests__|test|e2e)\/|\.(test|spec)\./.test(file);
const MIGRATION = /^supabase\/migrations\/.*\.sql$/;
const columns = (list: string): string => list.replace(/\s+/g, " ").split(",").map((c) => c.trim().replace(/"/g, "")).join(",");
const sorted = (list: string): string => list.split(",").sort().join(",");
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

/** The text between the bracket at `open` and its partner, or undefined when it has none. */
function inBrackets(sql: string, open: number): string | undefined {
  let depth = 0;
  for (let i = open; i < sql.length; i++) {
    if (sql[i] === "(") depth++;
    else if (sql[i] === ")" && --depth === 0) return sql.slice(open + 1, i);
  }
  return undefined;
}
/** Split at the commas that stand in no bracket. */
function topLevelParts(list: string): string[] {
  const parts = [""];
  let depth = 0;
  for (const c of list) {
    if (c === "(") depth++;
    else if (c === ")") depth--;
    if (c === "," && depth === 0) parts.push("");
    else parts[parts.length - 1] += c;
  }
  return parts;
}
/** The columns of a `unique (…)` or `primary key (…)` in this text. */
const keyColumns = (text: string): string | undefined => {
  const key = /\b(?:primary\s+key|unique)\b(?:\s+nulls\s+(?:not\s+)?distinct)?\s*\(/.exec(text);
  return key ? inBrackets(text, key.index + key[0].length - 1) : undefined;
};
const TABLE = String.raw`(?:"?public"?\s*\.\s*)?"?(\w+)"?`;

/** Tables with their unique columns, and the last file that defines each function. Migrations are read in order, DO blocks included; bodies of functions are not. */
export function readMigrations(migrations: ReadonlyArray<{ file: string; sql: string }>): { tables: Map<string, TableFacts>; functions: Map<string, string> } {
  const tables = new Map<string, TableFacts>();
  const functions = new Map<string, string>();
  for (const { file, sql } of migrations) {
    for (const statement of executedSql(sql).toLowerCase().split(";")) {
      const table = new RegExp(String.raw`\bcreate\s+table\s+(?:if\s+not\s+exists\s+)?${TABLE}\s*\(`).exec(statement);
      const index = new RegExp(String.raw`\bcreate\s+unique\s+index\b[\s\S]*?\bon\s+(?:only\s+)?${TABLE}\s*(?:using\s+\w+\s*)?\(`).exec(statement);
      const altered = new RegExp(String.raw`\balter\s+table\s+(?:if\s+exists\s+)?(?:only\s+)?${TABLE}`).exec(statement);
      const made = new RegExp(String.raw`\bcreate\s+(?:or\s+replace\s+)?function\s+${TABLE}\s*\(`).exec(statement);
      if (table) {
        const facts = tables.get(table[1]) ?? { file, uniques: [] };
        tables.set(table[1], facts);
        for (const part of topLevelParts(inBrackets(statement, table.index + table[0].length - 1) ?? "")) {
          const listed = keyColumns(part);
          const own = /^\s*"?(\w+)"?\s[\s\S]*\b(?:primary\s+key|unique)\b/.exec(part);
          if (listed !== undefined) facts.uniques.push(columns(listed));
          else if (own) facts.uniques.push(own[1]);
        }
      } else if (index) {
        const open = index.index + index[0].length - 1;
        const list = inBrackets(statement, open) ?? "";
        const partial = /\bwhere\b/.test(statement.slice(open + list.length + 2));
        tables.get(index[1])?.uniques.push(columns(list) + (partial ? " (only some rows)" : ""));
      } else if (altered) {
        for (const part of topLevelParts(statement)) {
          const listed = keyColumns(part);
          const added = /\badd\s+(?:column\s+)?(?:if\s+not\s+exists\s+)?(?!constraint\b)"?(\w+)"?\s[\s\S]*\b(?:primary\s+key|unique)\b/.exec(part)?.[1];
          const key = listed ?? added;
          if (key !== undefined) tables.get(altered[1])?.uniques.push(columns(key));
        }
      } else if (made) functions.set(made[1], file);
    }
  }
  return { tables, functions };
}

/** Every `onConflict: "a,b"` with the table that the same query chain names, or "?" when the chain starts elsewhere. */
export function conflictTargets(text: string): Array<{ table: string; target: string }> {
  if (!text.includes("onConflict")) return [];
  const source = new Project({ useInMemoryFileSystem: true }).createSourceFile("file.tsx", text);
  return source.getDescendantsOfKind(SyntaxKind.PropertyAssignment).flatMap((property) => {
    const value = property.getInitializer();
    if (property.getName() !== "onConflict" || !(Node.isStringLiteral(value) || Node.isNoSubstitutionTemplateLiteral(value))) return [];
    let table = "?";
    let at: Node | undefined = property.getFirstAncestorByKind(SyntaxKind.CallExpression);
    while (Node.isCallExpression(at)) {
      const callee: Node = at.getExpression();
      if (!Node.isPropertyAccessExpression(callee)) break;
      const first = at.getArguments()[0];
      if (callee.getName() === "from" && Node.isStringLiteral(first)) table = first.getLiteralValue();
      at = callee.getExpression();
    }
    return [{ table, target: columns(value.getLiteralValue()) }];
  });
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

/** Settings that nearly every suite imports. One value changed there would name them all, so it gets a plain question instead. */
const SETTINGS = "payments/src/settings_registry.ts";
/** The written reason, in the note of a new ledger entry. A file name or a test result that holds the word "pairwise" is not one. */
const NO_FACTOR = /no pairwise factor changed: *\S/i;

/** The files of a new ledger entry whose note gives that reason. */
function filesWithReason(line: string): string[] {
  try {
    const entry = JSON.parse(line) as { note?: unknown; files?: unknown } | null;
    return NO_FACTOR.test(String(entry?.note ?? "")) && Array.isArray(entry?.files) ? entry.files.map(String) : [];
  } catch {
    return []; // ledgerProblems reports a broken line
  }
}

/**
 * The pairwise suites that import the changed code. `gaps` are those where neither the suite nor its model or rows changed (founder rule:
 * extend the model whenever a factor changes); code that a new ledger entry names together with
 * the reason is left out.
 */
export function pairwiseSuites({ changed, files, read, ledger }: Repo): { suites: string[]; gaps: string[] } {
  const known = new Set(files);
  const live = changed.filter((f) => CODE.test(f) && !isTest(f) && f !== SETTINGS);
  const found = files.filter((f) => /pairwise\.test\.[cm]?tsx?$/.test(f)).flatMap((suite) => {
    const text = read(suite);
    const covered = unique(importsOf(text).map((spec) => resolveImport(suite, spec, known) ?? "").filter((f) => live.includes(f)));
    if (covered.length === 0) return [];
    const parts = [posix.basename(suite), ...all(text, /([\w.-]+\.(?:model\.txt|rows\.tsv|rows\.txt|seed\.tsv|pict))/g)];
    return [{ suite, covered, updated: changed.some((f) => parts.includes(posix.basename(f))) }];
  });
  const excused = new Set(ledger.head.slice(ledger.base.length).flatMap(filesWithReason));
  return {
    suites: found.map(({ suite }) => suite),
    gaps: found.filter(({ updated }) => !updated).flatMap(({ suite, covered }) => {
      const open = covered.filter((f) => !excused.has(f));
      return open.length > 0 ? [`${suite} covers ${open.join(", ")}`] : [];
    }),
  };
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
    // PostgreSQL takes the columns of a conflict target in any order.
    if (facts && !facts.uniques.some((key) => sorted(key) === sorted(target))) warn(`${f}: onConflict "${target}" on ${table} has no matching unique key over all rows (found: ${facts.uniques.join(" | ") || "none"})`);
  }

  say("Environment names read", unique(live.flatMap((f) => all(text.get(f) ?? "", /process\.env\.(\w+)/g))), 20);
  say("Changed tests", code.filter(isTest));
  if (live.length > 0 && !code.some(isTest)) lines.push("- No test file changed with this code.");
  for (const problem of ledgerProblems(repo)) warn(`ledger: ${problem}`);
  const { suites, gaps } = pairwiseSuites(repo);
  if (live.some((f) => f !== SETTINGS)) lines.push(`- Pairwise suites for this code: ${short(suites, 8) || "none (does it branch on several states? Then it needs a model)"}`);
  if (changed.has(SETTINGS)) lines.push("- Settings changed: is one of them a pairwise factor?");
  if (gaps.length > 0) warn(`pairwise: code changed without its suite or model: ${short(gaps, 6)} (extend the model, or write "No pairwise factor changed: <reason>" in the note of the ledger entry)`);
  const sql = [...used.map((t) => tables.get(t)?.file), ...called.map((f) => functions.get(f))].filter((f): f is string => f !== undefined && !changed.has(f));
  const cleaners = reporting.flatMap((f) => importsOf(repo.read(f)).map((spec) => resolveImport(f, spec, files))).filter((f): f is string => f !== undefined && !changed.has(f));
  return { lines, problems, anchors: [...new Set([...callers, ...usedFiles, ...sql, ...reporting, ...cleaners])] };
}

/** The block and the full text of the unchanged files. What does not fit is named at the top, never dropped without a word. */
export function bundle({ lines, anchors }: Pick<Block, "lines" | "anchors">, read: Repo["read"], maxChars = BUNDLE_MAX_CHARS): string {
  const notice = "- Left out of this file for its size: ";
  // Room for the block and for a notice that names every file, so the whole never passes the limit.
  let size = lines.join("\n").length + notice.length + anchors.join(", ").length + 2;
  const parts: string[] = [];
  const left: string[] = [];
  for (const file of anchors) {
    const part = `\n===== FILE ${file} (unchanged in this pull request) =====\n${read(file)}`;
    if (size + part.length + 1 > maxChars) left.push(file);
    else {
      parts.push(part);
      size += part.length + 1;
    }
  }
  return [...lines, ...(left.length > 0 ? [notice + left.join(", ")] : []), ...parts].join("\n");
}

export function parseArgs(argv: string[]): { base: string; head: string; after: string[]; bundle: string | undefined } {
  const given = new Map<string, string>();
  for (let i = 0; i < argv.length; i++) {
    const [, flag, inline] = /^(--\w+)(?:=([\s\S]*))?$/.exec(argv[i]) ?? [];
    // A word that is ignored would let the block describe another pair of commits than the one asked for.
    if (flag === undefined || !["--base", "--head", "--after", "--bundle"].includes(flag)) throw new Error(`unknown argument: ${argv[i]}`);
    const next = inline ?? argv[++i];
    if (next === undefined || next === "" || next.startsWith("--")) throw new Error(`${flag} needs a value`);
    given.set(flag, next);
  }
  const value = (flag: string): string | undefined => given.get(flag);
  return { base: value("--base") ?? "origin/main", head: value("--head") ?? "HEAD", after: (value("--after") ?? "").split(",").filter((n) => n !== ""), bundle: value("--bundle") };
}

const git = (...args: string[]): string => execFileSync("git", args, { encoding: "utf8", maxBuffer: 1 << 28 });

/** File names, with -z: without it git writes a name with an accent or a space in quotes, and the file is not found. */
export function fileNames(output: string): string[] {
  const list = output.split("\0").filter((f) => f !== "");
  const broken = list.find((f) => f.includes("\n"));
  // The texts are asked for by name, one per line.
  if (broken !== undefined) throw new Error(`a file name holds a line break: ${JSON.stringify(broken)}`);
  return list;
}
const names = (...args: string[]): string[] => fileNames(git(...args));

/** Reads the repository at `head`, compared with where it left `base`. */
export function loadRepo(baseRef: string, headRef: string): { repo: Repo; base: string; head: string } {
  const head = git("rev-parse", `${headRef}^{commit}`).trim();
  const base = git("merge-base", baseRef, head).trim();
  const files = names("ls-tree", "-r", "-z", "--name-only", head);
  // One git call for all the text: a call per file would take minutes.
  const wanted = files.filter((f) => TEXT.test(f));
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
      changed: names("diff", "-z", "--name-only", "--diff-filter=d", base, head),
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
