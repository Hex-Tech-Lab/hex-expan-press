/**
 * Rules mined from the reviews of PRs #204, #226, #232, #234 and #235 (December 2026).
 * Lessons: docs/lessons/PROJECT_LESSONS_HEX_EXPAN.md P47-P51. Cases: docs/lessons/review_cases.jsonl.
 *
 * Each rule was run on the version that had the mistake, and fires there. Precision comes first, so every rule lists what it misses.
 */
import { Node, SyntaxKind } from "ts-morph";
import type { SourceFile } from "ts-morph";
import type { Finding } from "../domain/Finding";
import type { Rule, RuleContext } from "../domain/Rule";
import { matchOf } from "../domain/match";
import { normalizePosixPath } from "../infra/PosixPath";
import { executedSql } from "./lessons-20261201";

type Text = Pick<Finding, "severity" | "title" | "why" | "fix">;

const isTestFile = (path: string): boolean => /(^|\/)(__tests__|tests?|e2e)\/|\.(test|spec)\.tsx?$/.test(path);
const finding = (ctx: RuleContext, node: Node, text: Text): Finding => ({
  file: normalizePosixPath(ctx.filePath),
  ...text,
  match: matchOf(node.getFirstAncestor((a) => Node.isStatement(a)) ?? node),
});

/** A text test on an error message: `message.includes("…")`, `err.message.startsWith("…")`, `/…/.test(err.message)`. */
const isMessageTest = (node: Node): boolean => {
  if (!Node.isCallExpression(node)) return false;
  const callee = node.getExpression();
  if (!Node.isPropertyAccessExpression(callee)) return false;
  const isMessage = (n: Node | undefined): boolean => n !== undefined && /(^|\.)(message|msg)(\.(toLowerCase|toUpperCase|trim))*$/i.test(n.getText().replace(/[?!()]/g, ""));
  if (/^(includes|startsWith|endsWith|match)$/.test(callee.getName())) return isMessage(callee.getExpression());
  return callee.getName() === "test" && isMessage(node.getArguments()[0]);
};
const HTTP_ERROR = /^[45]\d\d$/;
/** Whether this branch picks an HTTP error status: `status = 400`, `status: 400`, `return 400`. Nested functions and nested ifs are not read. */
const picksStatus = (branch: Node): boolean =>
  [branch, ...branch.getDescendants()].some((d) => {
    if (!Node.isNumericLiteral(d) || !HTTP_ERROR.test(d.getText())) return false;
    const inner = d.getFirstAncestor((a) => a === branch || Node.isIfStatement(a) || Node.isFunctionLikeDeclaration(a));
    if (inner !== undefined && inner !== branch) return false;
    const parent = d.getParent();
    if (Node.isReturnStatement(parent)) return true;
    if (Node.isPropertyAssignment(parent)) return /status/i.test(parent.getName());
    return Node.isBinaryExpression(parent) && parent.getOperatorToken().getKind() === SyntaxKind.EqualsToken && /status/i.test(parent.getLeft().getText());
  });

/**
 * PR #235: "validation failed" inside any error text made the answer a final 400, so a database fault whose text held those words
 * would have been dropped instead of delivered again. Flags an `if` or `?:` that tests the text of an error message and picks a 4xx
 * or 5xx answer from it.
 * Gaps: a status chosen through a variable set earlier, a switch, or a helper is not followed.
 */
export const ErrorTextDecidesStatusRule: Rule = {
  name: "lessons-20261225-error-text-decides-status",
  scope: "file",
  check: (ctx) => {
    if (isTestFile(ctx.filePath)) return [];
    const findings: Finding[] = [];
    const text: Text = {
      severity: "high",
      title: "The words of an error message decide the HTTP status",
      why: "Any other error whose text holds the same words gets the same answer. A final 4xx then drops a delivery that should be sent again (PR #235).",
      fix: "Give the error a class or a code where it is thrown, and decide on that.",
    };
    for (const node of (ctx.ast as SourceFile).getDescendants()) {
      if (Node.isIfStatement(node)) {
        const condition = node.getExpression();
        // An `else if` has its own condition, which is judged on its own.
        const branches = [node.getThenStatement(), node.getElseStatement()].filter((b): b is NonNullable<typeof b> => b !== undefined && !Node.isIfStatement(b));
        if ([condition, ...condition.getDescendants()].some(isMessageTest) && branches.some(picksStatus)) findings.push(finding(ctx, condition, text));
      } else if (Node.isConditionalExpression(node)) {
        const condition = node.getCondition();
        const picks = [node.getWhenTrue(), node.getWhenFalse()].some((n) => HTTP_ERROR.test(n.getText()) || picksStatus(n));
        if (picks && [condition, ...condition.getDescendants()].some(isMessageTest)) findings.push(finding(ctx, condition, text));
      }
    }
    return findings;
  },
};

/**
 * PR #235: a late or repeated job could replace the signed PDF that a consent row already pointed to with its hash.
 * Flags a Storage upload that is allowed to replace a file: the header `x-upsert: true`, or `upload(…, { upsert: true })`.
 * Gap: a PUT to the object path, which also replaces, is not seen. A file that is meant to change needs a reviewed baseline entry.
 */
export const StoredFileOverwriteRule: Rule = {
  name: "lessons-20261225-stored-file-overwrite",
  scope: "file",
  check: (ctx) => {
    if (isTestFile(ctx.filePath)) return [];
    return (ctx.ast as SourceFile).getDescendantsOfKind(SyntaxKind.PropertyAssignment)
      .filter((p) => {
        if (!/^["']?true["']?$/i.test(p.getInitializer()?.getText() ?? "")) return false;
        const name = p.getName().replace(/["']/g, "").toLowerCase();
        if (name === "x-upsert") return true;
        const call = p.getParent().getParent();
        return name === "upsert" && Node.isCallExpression(call) && /\.upload$/.test(call.getExpression().getText());
      })
      .map((p) => finding(ctx, p, {
        severity: "high",
        title: "An upload may replace a stored file",
        why: "A repeated or late run then changes a file whose hash is already on record, and the record no longer matches (PR #235).",
        fix: "Create only. When the path is taken, read the stored file and compare its hash.",
      }));
  },
};

/** Tables with one row per person and action, and the column that names the person. */
const ACTOR_COLUMN: Record<string, string> = { consents: "signed_by", esign_envelopes: "signer_id" };
/** Ordered by one of these, the first row is the newest or the oldest one. Ordered by an id, it is only a steady pick. */
const TIME_COLUMN = /_at$|date|time|version/;
const textOfArgument = (node: Node | undefined): string => (Node.isStringLiteral(node) ? node.getLiteralValue() : node?.getText() ?? "");
/** The part of a query chain below this call, without the text of its arguments' own chains. */
const chainCalls = (node: Node): Array<{ name: string; first: string; second: string }> => {
  const calls: Array<{ name: string; first: string; second: string }> = [];
  let at: Node | undefined = node;
  while (at !== undefined) {
    if (Node.isCallExpression(at)) {
      const callee: Node = at.getExpression();
      const first = at.getArguments()[0];
      if (Node.isPropertyAccessExpression(callee)) {
        calls.push({ name: callee.getName(), first: textOfArgument(first), second: textOfArgument(at.getArguments()[1]) });
        at = callee.getExpression();
        continue;
      }
    }
    at = undefined;
  }
  return calls;
};

/**
 * PR #226: the signer's name came from the newest C1 consent of the book, so with two users of one creator the agreement could
 * carry the other user's name. Six reviews passed it. Flags `from(T)…order(<a time>)…limit(1)` on a table in ACTOR_COLUMN without a filter
 * on the column that names the person.
 * Gaps: only the tables in ACTOR_COLUMN, only a query written as one chain, and not SQL functions. A question that is about the book
 * and not about a person ("which release was approved last") needs a reviewed baseline entry.
 */
export const LatestRowWithoutActorRule: Rule = {
  name: "lessons-20261225-latest-row-without-actor",
  scope: "file",
  check: (ctx) => {
    if (isTestFile(ctx.filePath)) return [];
    const findings: Finding[] = [];
    for (const call of (ctx.ast as SourceFile).getDescendantsOfKind(SyntaxKind.CallExpression)) {
      const callee = call.getExpression();
      if (!Node.isPropertyAccessExpression(callee) || callee.getName() !== "limit" || call.getArguments()[0]?.getText() !== "1") continue;
      // The whole chain: filters may also come after limit().
      let top: Node = call;
      while (Node.isPropertyAccessExpression(top.getParent()) || (Node.isCallExpression(top.getParent()) && (top.getParent() as Node).getFirstChild() === top)) top = top.getParentOrThrow();
      const calls = chainCalls(top);
      const table = calls.find((c) => c.name === "from")?.first ?? "";
      const actor = Object.hasOwn(ACTOR_COLUMN, table) ? ACTOR_COLUMN[table] : undefined;
      if (actor === undefined || !calls.some((c) => c.name === "order" && TIME_COLUMN.test(c.first))) continue;
      // Only an equal test names one person: `in` allows several, and `neq` everybody else.
      const isEqual = (c: { name: string; second: string }): boolean => c.name === "eq" || (c.name === "filter" && c.second === "eq");
      if (calls.some((c) => (isEqual(c) ? c.first === actor : c.name === "match" && new RegExp(`\\b${actor}\\b["']?\\s*:`).test(c.first)))) continue;
      findings.push(finding(ctx, call, {
        severity: "high",
        title: `The newest row of ${table} is read without naming the person (${actor})`,
        why: "With two users of one creator this can return the other person's row: their name, signature or answer (PR #226).",
        fix: `Filter by ${actor}. If the question is about the book and not a person, record that in the baseline.`,
      }));
    }
    return findings;
  },
};

/** A name in the public schema, with or without `public.` and quotes. A name in another schema does not match. */
const PUBLIC_NAME = String.raw`(?:"?public"?\s*\.\s*)?"?(\w+)\b(?!"?\s*\.)`;
/** Whether the migration gives service_role a right on this table, by name or on all tables. */
const grantsTo = (sql: string, table: string): boolean =>
  [...sql.matchAll(/\bgrant\b[^;]*?\bon\s+(?:table\s+)?([^;]*?)\s+to\b([^;]*)/g)].some(([, on, to]) =>
    /\bservice_role\b/.test(to)
    && (/^all\s+tables\s+in\s+schema\s+"?public"?$/.test(on.trim()) || on.split(",").some((name) => name.replace(/["\s]/g, "").replace(/^public\./, "") === table)));

/** Migrations before this date are applied already; the rule is for new ones. The first one it would have caught is of this day. */
const API_TABLE_RULES_SINCE = "20261223";

/**
 * PR #204 and again PR #232: a migration made a table the API could not see until someone reloaded its cache. PR #204: it also gave
 * the server no explicit right to the table. Flags a new, dropped or renamed public table, view or column without `notify pgrst, 'reload schema'`, and a
 * new public table without a grant to service_role.
 * Gaps: functions are not checked, because `create or replace` of a known one needs no reload; a table made inside a function, or by
 * `execute` with a string, is not seen.
 */
export const ApiTableNotReadyRule: Rule = {
  name: "lessons-20261225-api-table-not-ready",
  languages: ["sql"],
  check: (ctx) => {
    const date = /supabase\/migrations\/(\d{8})\d*_[^/]*\.sql$/.exec(normalizePosixPath(ctx.filePath))?.[1];
    if (date === undefined || date < API_TABLE_RULES_SINCE) return [];
    const sql = executedSql((ctx.ast as SourceFile).getFullText()).toLowerCase();
    const file = normalizePosixPath(ctx.filePath);
    const tables = [...sql.matchAll(new RegExp(String.raw`\bcreate\s+table\s+(?:if\s+not\s+exists\s+|(?!if\s+not\s))${PUBLIC_NAME}`, "g"))].map((m) => m[1]);
    const findings: Finding[] = tables
      .filter((table) => !grantsTo(sql, table))
      .map((table) => ({
        file,
        severity: "high" as const,
        title: `New table ${table} gives service_role no explicit right`,
        why: "The server then depends on project defaults and can fail with 42501 (PR #204).",
        fix: `grant select, insert … on table public.${table} to service_role; only the rights the code uses.`,
      }));
    const changesShape = tables.length > 0 || /\b(drop\s+(table|view)|alter\s+(table|view)\b[^;]*\b(drop\s+column|rename))\b/.test(sql) || new RegExp(String.raw`\bcreate\s+(?:or\s+replace\s+)?view\s+${PUBLIC_NAME}`).test(sql) || /\balter\s+table\b[^;]*\badd\s+column\b/.test(sql);
    if (changesShape && !/\bnotify\s+pgrst\s*,\s*'reload schema'/.test(sql)) {
      findings.push({
        file,
        severity: "high",
        title: "A changed table, view or column without a reload of the API's schema cache",
        why: "The API works with the old shape until someone reloads the cache (PRs #204 and #232).",
        fix: "End the migration with: notify pgrst, 'reload schema';",
      });
    }
    return findings;
  },
};
