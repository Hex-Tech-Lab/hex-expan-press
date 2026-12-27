/**
 * Rules mined from the cubic review of PRs #165 (commit-guard installer, merged),
 * #166 (series recorder schedule) and #167 (dependency bumps and the sale_contacts
 * migration), 2026-12-01.
 * Classification: docs/lessons/PROJECT_LESSONS_HEX_EXPAN.md (P24-P31) and
 * ECOSYSTEM_LESSONS.md (E13-E15). Vectors: scripts/lessons/vectors.ts (V3 fail-open,
 * V9 shell and quoting, V11 retention).
 *
 * - ShellSubstitutionFailOpenRule: PR #165 F1 (cubic P1). `$(git ... 2>/dev/null)`
 *   followed by `exit 0` turns a failed repository lookup into a silent pass.
 * - GeneratedShellSingleQuotedInterpolationRule: PR #165 F2 (cubic P1). A path
 *   interpolated into a single-quoted literal of generated shell breaks on an apostrophe.
 * - CommonDirParentAsCheckoutRule: PR #165 F3 (cubic P2). The parent of the git common
 *   dir is not the checkout root for an external git dir. Applies to shell and Python.
 * - PiiColumnWithoutRetentionRule: PR #167 F2 (cubic P1). A buyer-email column with no
 *   retention or erasure mechanism in the same migration.
 *
 * Text-based rules: they read the raw file text (ctx.ast.getText()). Shell and Python
 * files reach them through the runner's script pass (scripts/qa-intel.ts), not the
 * TypeScript pass. Only the conflict-marker rule also reads scripts, in the text pass.
 *
 * Known gaps of the shell and Python rules: they read one line at a time (the fail-open rule also
 * looks at the next three), so a lookup in a subshell such as `$(cd dir && git ...)`, a command split
 * over several lines, or an exit further away is not flagged.
 * The fail-open rule matches the shape of an empty-value check, not its logic: `[ -z "$X" ] || exit 1`
 * counts as a guard although it is inverted.
 * Known gap of the SQL rule: a semicolon inside a string literal splits the statement, which can
 * hide a table.
 */
import type { Finding } from "../domain/Finding";
import type { Rule, RuleContext } from "../domain/Rule";
import { matchOfLines } from "../domain/match";
import { normalizePosixPath as posix } from "../infra/PosixPath";

type TextAst = { getText(): string };

function textOf(ctx: RuleContext): string {
  return (ctx.ast as TextAst).getText();
}

function isComment(line: string): boolean {
  return /^\s*#/.test(line);
}

/**
 * The line without its shell comment. A # starts a comment only outside quotes, at the start of a word.
 * Quotes are followed within one line and are not nested, so a string that spans lines, or quotes inside a
 * quoted $(...), can be misread.
 */
function stripShellComment(line: string): string {
  let quote: "" | "'" | '"' | "$'" = "";
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quote === "$'") {
      if (c === "\\") i++;
      else if (c === "'") quote = "";
    } else if (quote === "'") {
      if (c === "'") quote = "";
    } else if (quote === '"') {
      if (c === "\\") i++;
      else if (c === '"') quote = "";
    } else if (c === "\\") {
      i++;
    } else if (c === "$" && line[i + 1] === "$") {
      i++; // $$ is the process id, so a quote after it is an ordinary quote
    } else if (c === "$" && line[i + 1] === "'") {
      quote = "$'";
      i++;
    } else if (c === "'" || c === '"') {
      quote = c;
    } else if (c === "#" && (i === 0 || /[\s;&|()]/.test(line[i - 1]))) {
      return line.slice(0, i);
    }
  }
  return line;
}

// A lookahead, because two delimiters can share a dollar sign ($a$b$).
const DOLLAR_DELIMITERS = /(?=(\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$))/g;

/** Every dollar-quote delimiter by position, and the positions of each one in order. One pass, so finding closers stays linear. */
function dollarDelimiters(sql: string): { at: Map<number, string>; positions: Map<string, { list: number[]; next: number }> } {
  const at = new Map<number, string>();
  const positions = new Map<string, { list: number[]; next: number }>();
  for (const match of sql.matchAll(DOLLAR_DELIMITERS)) {
    at.set(match.index, match[1]);
    const known = positions.get(match[1]);
    if (known) known.list.push(match.index);
    else positions.set(match[1], { list: [match.index], next: 0 });
  }
  return { at, positions };
}

/** The text ends where the body of a DO block must follow. */
const DO_BODY_NEXT = /\bdo\s*(?:language\s*(?:\w+|''|"[^"]*")\s*)?$/i;
/** The words right before the body of a function. */
const FUNCTION_BODY_NEXT = /\bas\s*$/i;
/** The last words written, with a run of white space as one space. */
function tail(out: string[]): string {
  let text = "";
  for (let i = out.length - 1; i >= 0 && text.length < 60; i--) text = /^\s*$/.test(out[i]) ? (text.startsWith(" ") ? text : ` ${text}`) : out[i] + text;
  return text;
}

/**
 * Lex PostgreSQL text so comments, dollar-quoted literals, and ordinary single-quoted strings do not
 * disguise each other. A dollar-quoted body ($$...$$ or $tag$...$tag$) is scanned as SQL of its own: no
 * token in it reaches past its closer, so quote state never leaks out while function SQL stays visible.
 * An opener with no closer is plain text. Open bodies are kept on a stack, not in recursion, so deep
 * nesting cannot overflow.
 */
function scanSql(sql: string, opts: { stripComments: boolean; stripOrdinaryStrings: boolean; executedOnly?: boolean; bodiesOnly?: boolean; lineComment?: (comment: string) => string }): string {
  const out: string[] = [];
  const { at, positions } = dollarDelimiters(sql);
  const open: Array<{ delim: string; outerLimit: number }> = [];
  let limit = sql.length;
  let i = 0;
  // Where a token can start whatever character is before it: the text itself, a dollar-quoted body, or just after one.
  let fresh = 0;
  while (true) {
    if (i >= limit) {
      const body = open.pop();
      if (body === undefined) break;
      out.push(body.delim);
      i = limit + body.delim.length;
      fresh = i;
      limit = body.outerLimit;
      continue;
    }
    const c = sql[i];
    if (c === "-" && sql[i + 1] === "-") {
      // Read only to the end of the current body: a search of the whole text for each comment would be quadratic.
      let end = Math.min(i + 2, limit);
      while (end < limit && sql[end] !== "\n") end++;
      out.push(opts.lineComment ? opts.lineComment(sql.slice(i, end)) : opts.stripComments ? " " : sql.slice(i, end));
      i = end;
    } else if (c === "/" && sql[i + 1] === "*") {
      let j = i + 2;
      let depth = 1;
      while (j < limit && depth > 0) {
        if (sql[j] === "/" && sql[j + 1] === "*") {
          depth++;
          j += 2;
        } else if (sql[j] === "*" && sql[j + 1] === "/") {
          depth--;
          j += 2;
        } else {
          j++;
        }
      }
      j = Math.min(j, limit);
      out.push(opts.stripComments ? " " : sql.slice(i, j));
      i = j;
    } else if (c === '"') {
      let j = i + 1;
      while (j < limit) {
        if (sql[j] === '"') {
          j++;
          if (sql[j] !== '"') break;
        }
        j++;
      }
      j = Math.min(j, limit);
      out.push(sql.slice(i, j));
      i = j;
    } else if (
      c === "'" ||
      ((c === "e" || c === "E") && sql[i + 1] === "'" && (i === fresh || !/[A-Za-z0-9_$]/.test(sql[i - 1])))
    ) {
      const isEscape = c !== "'";
      let j = isEscape ? i + 2 : i + 1;
      while (j < limit) {
        if (isEscape && sql[j] === "\\") {
          j += 2;
        } else if (sql[j] === "'") {
          j++;
          if (sql[j] !== "'") break;
          j++;
        } else {
          j++;
        }
      }
      j = Math.min(j, limit);
      const literal = sql.slice(i, j);
      if (opts.executedOnly && DO_BODY_NEXT.test(tail(out))) {
        // `do '…'`: the string is the block, with its quotes doubled.
        const body = literal.slice(isEscape ? 2 : 1, -1).replace(/''/g, "'");
        out.push("$$", scanSql(isEscape ? body.replace(/\\n/g, "\n").replace(/\\(.)/g, "$1") : body, opts), "$$");
      } else if (opts.executedOnly && /^e?'reload schema'$/i.test(literal)) out.push("'reload schema'");
      // The name of a JSON key is part of an index: `details->>'sale_id'`.
      else if (opts.executedOnly && /->>?\s*$/.test(tail(out))) out.push(literal);
      else out.push(opts.stripOrdinaryStrings ? "''" : literal);
      i = j;
    } else if (c === "$" && (i === fresh || !/[A-Za-z0-9_$]/.test(sql[i - 1]))) {
      const delim = at.get(i);
      const bodyStart = i + (delim?.length ?? 0);
      const same = delim === undefined ? undefined : positions.get(delim);
      // The scan only moves forward, so each list is walked once.
      while (same && same.list[same.next] < bodyStart) same.next++;
      const close = same?.list[same.next];
      if (delim === undefined || close === undefined || close + delim.length > limit) {
        out.push(c);
        i++;
      } else if ((opts.executedOnly || (opts.bodiesOnly && !FUNCTION_BODY_NEXT.test(tail(out)))) && !DO_BODY_NEXT.test(tail(out))) {
        // Two tags side by side (`$m$$m$`) hold a `$$`, which would look like the end of the body around them.
        out.push(...(opts.bodiesOnly ? ["''"] : [delim, delim]));
        i = close + delim.length;
        fresh = i;
      } else {
        out.push(delim);
        open.push({ delim, outerLimit: limit });
        limit = close;
        i = bodyStart;
        fresh = i;
      }
    } else {
      out.push(c);
      i++;
    }
  }
  return out.join("");
}

/** Remove SQL line comments and block comments while preserving string literals. */
export function stripSqlComments(sql: string): string {
  return scanSql(sql, { stripComments: true, stripOrdinaryStrings: false });
}

/**
 * The code with the bodies of its functions: comments are gone and strings are empty, those in dollar quotes too. `lineComment` says
 * what stands in place of a line comment.
 */
export function sqlWithBodies(sql: string, lineComment: (comment: string) => string): string {
  return scanSql(sql, { stripComments: true, stripOrdinaryStrings: true, bodiesOnly: true, lineComment });
}

/**
 * What a migration runs when it is applied: comments and the bodies of functions are gone, the bodies of DO blocks stay, and strings
 * are empty (the reload message and JSON key names excepted), so that no word, `;` or `$$` inside one is read as SQL. SQL that a DO block builds as a string (`execute '…'`) is not seen.
 */
export function executedSql(sql: string): string {
  return scanSql(sql, { stripComments: true, stripOrdinaryStrings: true, executedOnly: true });
}

export const ShellSubstitutionFailOpenRule: Rule = {
  name: "lessons-20261201-shell-substitution-fail-open",
  languages: ["sh"],
  check: (ctx: RuleContext) => {
    if (!/\.sh$/.test(ctx.filePath)) return [];
    // Comments are not code: they cannot guard the lookup or exit for it.
    const lines = textOf(ctx).split("\n").map(stripShellComment);
    const findings: Finding[] = [];
    lines.forEach((line, i) => {
      if (!/\$\(\s*git\b[^)]*2>\/dev\/null/.test(line)) return;
      const following = lines.slice(i + 1, i + 4);
      // A lookup whose captured variable is checked for empty and exits nonzero is guarded:
      // the empty value cannot reach the exit 0. Only an unguarded lookup fails open.
      // The variable must match as a whole name ($FOO or ${FOO}), so $FOO_BAR does not count. ${FOO:-} still
      // tests for empty; ${FOO:-x} does not, because its default hides the empty value.
      // The assignment may carry a declaration keyword: `local X=`, `export X=`, `declare X=`, `readonly X=`.
      const assigned = /^\s*(?:(?:local|export|declare|readonly)\s+)?\\?"?([A-Za-z_]\w*)=/.exec(line)?.[1];
      const reference = assigned === undefined ? undefined : new RegExp(`\\$(?:${assigned}(?!\\w)|\\{${assigned}(?::?-)?\\})`);
      const exitsZero = (l: string): boolean => /\bexit\s+0\b/.test(l);
      // Only a guard on an earlier line than the first exit 0 can prevent reaching that exit 0. A quoted "exit 0" counts too:
      // eval, trap and printf -v can run it, and a false alarm on a message is preferred to a miss.
      const firstExitZero = following.findIndex(exitsZero);
      const guardWindow = firstExitZero === -1 ? following : following.slice(0, firstExitZero);
      const guarded =
        reference !== undefined &&
        guardWindow.some((l) => /\[\s*-z\b/.test(l) && reference.test(l) && /\bexit\s+[1-9]\d*\b/.test(l));
      // An exit 0 on the lookup's own line runs before any check on a later line, so such a check cannot excuse it.
      // A check on that same line is not read, so it is reported too: a false alarm is preferred to a miss.
      if (exitsZero(line) || (!guarded && firstExitZero !== -1)) {
        findings.push({
          file: posix(ctx.filePath),
          severity: "high",
          title: "Shell: git lookup failure suppressed, then exit 0",
          why: "A failed `git` lookup inside $(...) with 2>/dev/null produces an empty value, and an exit 0 on that line or in the next three lets the check pass. The gate fails open (PR #165 F1).",
          fix: "Capture the failure and exit nonzero, or name the reason on stderr. Test the failure path with a marker file that proves the guarded step did not run.",
          match: matchOfLines([line, ...following].join("\n")),
        });
      }
    });
    return findings;
  },
};

export const GeneratedShellSingleQuotedInterpolationRule: Rule = {
  name: "lessons-20261201-generated-shell-single-quote-interpolation",
  languages: ["sh"],
  check: (ctx: RuleContext) => {
    if (!/\.sh$/.test(ctx.filePath)) return [];
    const findings: Finding[] = [];
    textOf(ctx).split("\n").forEach((line) => {
      if (isComment(line)) return;
      // A generated-shell line carries escaped double quotes (\") and interpolates an
      // installer variable inside a single-quoted literal ('$NAME').
      if (!line.includes('\\"')) return;
      if (!/'\$\{?[A-Za-z_]\w*\}?[^']*'/.test(line)) return;
      findings.push({
        file: posix(ctx.filePath),
        severity: "high",
        title: "Shell: install-time path interpolated into a single-quoted literal",
        why: "The value is pasted between single quotes in generated shell. A path with an apostrophe ends the literal, and the rest of the path is parsed as shell (PR #165 F2).",
        fix: "Escape the value for POSIX sh (replace each ' with '\\'') or resolve it at runtime. Add a test with an apostrophe and a space in the install path.",
      });
    });
    return findings;
  },
};

export const CommonDirParentAsCheckoutRule: Rule = {
  name: "lessons-20261201-common-dir-parent-as-checkout",
  languages: ["sh", "py"],
  check: (ctx: RuleContext) => {
    if (!/\.(sh|py)$/.test(ctx.filePath)) return [];
    const findings: Finding[] = [];
    textOf(ctx).split("\n").forEach((line) => {
      if (isComment(line)) return;
      if (!/common[_-]?dir/i.test(line)) return;
      if (!/dirname|\.parent\b/.test(line)) return;
      findings.push({
        file: posix(ctx.filePath),
        severity: "medium",
        title: "Git common dir parent used as the checkout root",
        why: "The parent of the git common dir is the checkout only for a standard layout. With an external git dir it is not (PR #165 F3).",
        fix: "Resolve an actual checkout from `git worktree list --porcelain` or `git rev-parse --show-toplevel` and verify it is a working tree containing the target file (under `--separate-git-dir`, the first entry can name the git metadata directory).",
      });
    });
    return findings;
  },
};

// A column whose name ends in "email" (buyer_email, customer_email, contact_email, "email") with a
// text-like type. The lookbehind stops a match inside a longer word (email_verified does not end in email).
// Known gap: the type list is text, citext and varchar; `character varying` and other types are not matched.
// support_email is exempt by name: it is the shop's own published contact address, not buyer personal data.
const EMAIL_COLUMN = /(?<![A-Za-z0-9_])(?!"?support_email"?\s+(?:text|citext|varchar)\b)"?[A-Za-z0-9_]*email"?\s+(?:text|citext|varchar)\b/i;

/** One SQL identifier: a double-quoted name (case kept) or a bare word. */
const IDENT = String.raw`(?:"[^"]+"|\w+)`;
/** A name with an optional schema: `schema.table` or `table`. */
const QUALIFIED = String.raw`(${IDENT}(?:\s*\.\s*${IDENT})?)`;
const CREATE_TABLE = new RegExp(String.raw`\bcreate\s+table\s+(?:if\s+not\s+exists\s+)?${QUALIFIED}`, "i");
const ALTER_TABLE = new RegExp(String.raw`\balter\s+table\s+(?:if\s+exists\s+)?(?:only\s+)?${QUALIFIED}`, "i");
const DELETE_FROM = new RegExp(String.raw`\bdelete\s+from\s+(?:only\s+)?${QUALIFIED}`, "gi");
const NAME_PARTS = new RegExp(String.raw`^(?:(${IDENT})\s*\.\s*)?(${IDENT})$`);

/** Unquoted identifiers fold to lower case, as PostgreSQL does. Quoted ones keep their case. */
function unquote(identifier: string): string {
  return identifier.startsWith('"') ? identifier.slice(1, -1) : identifier.toLowerCase();
}

type TableRef = { key: string; label: string };

/**
 * A distinct `JSON.stringify([schema, table])` key plus readable `schema.table` label for a
 * (possibly schema-qualified, possibly quoted) name. A name with no schema belongs to public.
 * Returns undefined when the text is not a plain name.
 */
function tableRef(qualified: string): TableRef | undefined {
  const parts = NAME_PARTS.exec(qualified.trim());
  if (!parts) return undefined;
  const schema = parts[1] === undefined ? "public" : unquote(parts[1]);
  const table = unquote(parts[2]);
  return { key: JSON.stringify([schema, table]), label: `${schema}.${table}` };
}

/**
 * The tables that hold an email column. Each statement (split on `;`) is read once: a CREATE
 * TABLE or ALTER TABLE statement that declares an email column names its table. A column inside
 * a function signature (RETURNS TABLE, parameters) names no table and is not returned here; the
 * caller then fails closed if no table is found at all.
 */
function emailTables(code: string): TableRef[] {
  const tables = new Map<string, string>();
  for (const statement of code.split(";")) {
    if (!EMAIL_COLUMN.test(statement)) continue;
    const named = CREATE_TABLE.exec(statement)?.[1] ?? ALTER_TABLE.exec(statement)?.[1];
    const ref = named === undefined ? undefined : tableRef(named);
    if (ref !== undefined) tables.set(ref.key, ref.label);
  }
  return [...tables.entries()].map(([key, label]) => ({ key, label }));
}

/**
 * The distinct table keys that some real DELETE FROM in the migration names.
 * Ordinary single-quoted strings are cleared first so descriptive text cannot count as a delete,
 * while dollar-quoted function bodies remain visible.
 */
function deleteTargets(code: string): Set<string> {
  const targets = new Set<string>();
  const executable = scanSql(code, { stripComments: false, stripOrdinaryStrings: true });
  for (const match of executable.matchAll(DELETE_FROM)) {
    const ref = tableRef(match[1]);
    if (ref !== undefined) targets.add(ref.key);
  }
  return targets;
}

function piiFinding(file: string, detail: string): Finding {
  return {
    file,
    severity: "high",
    title: "Personal email column without a retention or erasure mechanism",
    why: `The migration stores an email address (${detail}) and no purge, erasure or retention code deletes it from that table. The data then has no end date (PR #167 F2; GDPR Art. 5(1)(e) storage limitation).`,
    fix: "Add the retention mechanism in the same migration: a purge function or pg_cron job that deletes from the table, plus an erasure path. Put a pg_cron command in dollar quotes, because this rule reads a single-quoted one as text. Record the retention window in the settings registry.",
  };
}

/**
 * PiiColumnWithoutRetentionRule. Every table that holds an email column must have a delete
 * from that same table, and the migration must name a purge, erasure or retention mechanism.
 * One finding is reported per table, all with the same title. An unrelated delete does not
 * satisfy it. Comments are stripped, so a comment cannot satisfy it. A migration in which no
 * table can be identified for its email columns fails closed.
 * Known limits: when at least one table is identified, an email column outside any CREATE or
 * ALTER TABLE statement (a function signature) is not reported. The check confirms that a
 * delete exists for each table, not that its window or predicate is correct. The mechanism word is
 * matched as text, so one inside an SQL string also counts.
 */
export const PiiColumnWithoutRetentionRule: Rule = {
  name: "lessons-20261201-pii-column-without-retention",
  languages: ["sql"],
  check: (ctx: RuleContext) => {
    if (!/\.sql$/.test(ctx.filePath)) return [];
    const code = stripSqlComments(textOf(ctx));
    if (!EMAIL_COLUMN.test(code)) return [];
    const keyword = /\bpurge|\berasur|\bretention/i.test(code);
    const tables = emailTables(code);
    const file = posix(ctx.filePath);
    // Fail closed when no email column can be tied to a table.
    if (tables.length === 0) {
      return [piiFinding(file, "no table could be identified for the email column")];
    }
    const deleted = deleteTargets(code);
    return tables
      .filter(({ key }) => !(deleted.has(key) && keyword))
      .map(({ label }) => piiFinding(file, `table ${label} holds an email column and has no delete from that table`));
  },
};
