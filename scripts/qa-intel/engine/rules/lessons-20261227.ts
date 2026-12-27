/**
 * Rule mined from the outside review of PR #277 (27 December 2026) and the questions that followed it.
 * Lesson: docs/lessons/PROJECT_LESSONS_HEX_EXPAN.md P54. Precision comes first, so the rule lists what it misses.
 */
import type { SourceFile } from "ts-morph";
import type { Rule } from "../domain/Rule";
import { normalizePosixPath } from "../infra/PosixPath";
import { sqlWithBodies } from "./lessons-20261201";

/** Migrations from this day on. Earlier ones are applied and cannot be changed. */
const SINCE = "20261227";
/** Up to its body a function has no `;` once strings are empty, so a function without a `$` body cannot take the next one's. */
const FUNCTION_BODY = /\bcreate\s+(?:or\s+replace\s+)?function\s+([\w."]+)[^;]*?\bas\s+(\$\w*\$)([\s\S]*?)\2/gi;
/** What makes the other side wait. Not a lock that is only tried, rows that are skipped, or a table mode that lets writers in. */
const TAKES_A_LOCK = /\bfor\s+(?:(?:no\s+key\s+)?update|(?:key\s+)?share)\b(?![^;]*?\bskip\s+locked\b)|\block\s+table\b(?![^;]*?\bin\s+(?:access\s+share|row\s+share|row\s+exclusive|share\s+update\s+exclusive)\s+mode\b)|\bpg_advisory_(?:xact_)?lock(?:_shared)?\b/i;
const CHANGE = String.raw`\b(?:update|delete\s+from)\s+(?:only\s+)?([\w."]+)`;
const ABSENT = String.raw`\bnot\s+exists\s*\(`;
/** The check stands in the change itself, or before it in a `with` of the same statement. */
const CHANGES_ON_ABSENCE = new RegExp(String.raw`${CHANGE}[^;]*?${ABSENT}|\bwith\s[^;]*?${ABSENT}[^;]*?${CHANGE}`, "i");
/** A comment that starts with the words and goes on for three more at least: "No lock on public.orders" gives no reason. */
const RACE_NOTE = /^--\s*no lock\b[^A-Za-z0-9]*(?:[A-Za-z0-9]\S*\s+){2,}[A-Za-z0-9]/i;
/** An em space: white space to the scanner, so it hides no `do` or `as` before a body, and nothing that SQL code can hold. */
const NOTED = "\u2003";

/**
 * An update or delete that depends on a row not being there, in a function that takes no lock: the row can arrive between the check and
 * the end of the transaction. That can be harmless, so the rule asks for a decision and not for a lock: a comment that starts
 * with "No lock", in the function or right before it, and says what a late row costs.
 * It is a reminder, not a proof. It also asks about a `with` that the change does not use. It misses, among others: a check and a write
 * in two statements, `not in`, a count compared with zero, an insert, dynamic SQL, a procedure, a body in single quotes or
 * `begin atomic`, a name in quotes that holds a `;` or the words of a lock, a function made inside another one or first in a `do` block,
 * a lock taken in one branch only or on some other row, and an isolation level set by the caller. Whether the stated harm is right is
 * for the review.
 */
export const SqlAbsenceCheckWithoutLockRule: Rule = {
  name: "lessons-20261227-sql-absence-check-without-lock",
  languages: ["sql"],
  check: (ctx) => {
    const file = normalizePosixPath(ctx.filePath);
    const date = /supabase\/migrations\/(\d{8})\d*_[^/]*\.sql$/.exec(file)?.[1];
    if (date === undefined || date < SINCE) return [];
    const sql = sqlWithBodies((ctx.ast as SourceFile).getFullText(), (comment) => (RACE_NOTE.test(comment) ? NOTED : " "));
    return [...sql.matchAll(FUNCTION_BODY)].flatMap((match) => {
      const [, name, , body] = match;
      // The note stands in the function or in the comment right before it, and speaks for that function only.
      const before = sql.slice(sql.lastIndexOf(";", match.index) + 1, match.index);
      if (`${before} ${body}`.includes(NOTED)) return [];
      const change = CHANGES_ON_ABSENCE.exec(body);
      // `create policy … for update` names a command, not a lock.
      if (!change || TAKES_A_LOCK.test(body.replace(/\bcreate\s+policy\b[^;]*/gi, ""))) return [];
      return [{
        file,
        severity: "high" as const,
        title: `${name} changes ${change[1] ?? change[2]} when a row is absent, without a lock or a word about the race`,
        why: "The missing row can be committed by someone else before this transaction ends, and the change is made all the same (PR #277).",
        fix: 'Take a lock the writer of that row takes too, or write "-- No lock: …" with what a late row costs and who repairs it.',
      }];
    });
  },
};
