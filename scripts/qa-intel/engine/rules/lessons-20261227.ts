/**
 * Rule mined from the outside review of PR #277 (27 December 2026) and the questions that followed it.
 * Lesson: docs/lessons/PROJECT_LESSONS_HEX_EXPAN.md P54. Precision comes first, so the rule lists what it misses.
 */
import type { SourceFile } from "ts-morph";
import type { Rule } from "../domain/Rule";
import { normalizePosixPath } from "../infra/PosixPath";
import { emptySqlStrings, stripSqlComments } from "./lessons-20261201";

/** Migrations from this day on. Earlier ones are applied and cannot be changed. */
const SINCE = "20261227";
/** Up to its body a function has no `;` once strings are empty, so a function without a `$` body cannot take the next one's. */
const FUNCTION_BODY = /\bcreate\s+(?:or\s+replace\s+)?function\s+([\w."]+)[^;]*?\bas\s+(\$\w*\$)([\s\S]*?)\2/gi;
const TAKES_A_LOCK = /\bfor\s+(?:no\s+key\s+)?update\b|\bfor\s+(?:key\s+)?share\b|\block\s+table\b|\bpg_(?:try_)?advisory_(?:xact_)?lock\b/i;
const CHANGES_ON_ABSENCE = /\b(update|delete\s+from)\s+(?:only\s+)?([\w."]+)[^;]*?\bnot\s+exists\s*\(/i;
/** A comment that starts with the words and goes on for three more at least. "No lock" alone and "TODO: no lock yet" say nothing about the cost. The end of a block comment stays, so that it still closes. */
const RACE_NOTE = /--[ \t]*no lock\b(?=(?:[^\n\w]+\w+){3})[^\n]*?(?=\*\/|\n|$)/gi;
const NOTED = "race_is_stated_here";

/** The code without comments and string contents, with a word in place of each race note. */
const readSql = (text: string): string => stripSqlComments(emptySqlStrings(text).replace(RACE_NOTE, ` ${NOTED} `));

/**
 * An update or delete that depends on a row not being there, in a function that takes no lock: the row can arrive between the check and
 * the end of the transaction. That can be harmless, so the rule asks for a decision and not for a lock: a comment that starts
 * with "No lock", in the function or right before it, and says what a late row costs.
 * Misses: a check and a write in two statements, `not in`, a count compared with zero, an insert, dynamic SQL, a body in single quotes or `begin atomic`, and an isolation level set by
 * the caller. A lock on some other row silences it too. It cannot judge whether the stated harm is right; the review does that.
 */
export const SqlAbsenceCheckWithoutLockRule: Rule = {
  name: "lessons-20261227-sql-absence-check-without-lock",
  languages: ["sql"],
  check: (ctx) => {
    const file = normalizePosixPath(ctx.filePath);
    const date = /supabase\/migrations\/(\d{8})\d*_[^/]*\.sql$/.exec(file)?.[1];
    if (date === undefined || date < SINCE) return [];
    const sql = readSql((ctx.ast as SourceFile).getFullText());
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
        title: `${name} changes ${change[2]} when a row is absent, without a lock or a word about the race`,
        why: "The missing row can be committed by someone else before this transaction ends, and the change is made all the same (PR #277).",
        fix: 'Take a lock the writer of that row takes too, or write "-- No lock: …" with what a late row costs and who repairs it.',
      }];
    });
  },
};
