/**
 * Rule mined from the outside review of PR #277 (27 December 2026) and the questions that followed it.
 * Lesson: docs/lessons/PROJECT_LESSONS_HEX_EXPAN.md P54. Precision comes first, so the rule lists what it misses.
 */
import type { SourceFile } from "ts-morph";
import type { Rule } from "../domain/Rule";
import { normalizePosixPath } from "../infra/PosixPath";

/** Migrations from this day on. Earlier ones are applied and cannot be changed. */
const SINCE = "20261227";
const FUNCTION_BODY = /\bcreate\s+(?:or\s+replace\s+)?function\s+([\w."]+)[\s\S]*?\bas\s+(\$\w*\$)([\s\S]*?)\2/gi;
const TAKES_A_LOCK = /\bfor\s+(?:no\s+key\s+)?update\b|\bfor\s+(?:key\s+)?share\b|\block\s+table\b|\bpg_(?:try_)?advisory_(?:xact_)?lock\b/i;
const CHANGES_ON_ABSENCE = /\b(update|delete\s+from)\s+(?:only\s+)?([\w."]+)[^;]*?\bnot\s+exists\s*\(/i;
const STATES_THE_RACE = /--[^\n]*\bno lock\b/i;

/**
 * An update or delete that depends on a row not being there, in a function that takes no lock: the row can arrive between the check and
 * the end of the transaction. That can be harmless, so the rule asks for a decision and not for a lock: a comment with the words
 * "No lock" that says what a late row costs.
 * Misses: a check and a write in two statements, `not in`, a count compared with zero, an insert, dynamic SQL, and an isolation level set by
 * the caller. A lock on some other row silences it too. It cannot judge whether the stated harm is right; the review does that.
 */
export const SqlAbsenceCheckWithoutLockRule: Rule = {
  name: "lessons-20261227-sql-absence-check-without-lock",
  languages: ["sql"],
  check: (ctx) => {
    const file = normalizePosixPath(ctx.filePath);
    const date = /supabase\/migrations\/(\d{8})\d*_[^/]*\.sql$/.exec(file)?.[1];
    if (date === undefined || date < SINCE) return [];
    const text = (ctx.ast as SourceFile).getFullText();
    if (STATES_THE_RACE.test(text)) return [];
    return [...text.matchAll(FUNCTION_BODY)].flatMap(([, name, , body]) => {
      const code = body.replace(/--[^\n]*/g, "");
      const change = CHANGES_ON_ABSENCE.exec(code);
      if (!change || TAKES_A_LOCK.test(code)) return [];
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
