/**
 * Rules mined from the cubic review of PRs #165 (commit-guard installer, merged),
 * #166 (series recorder schedule) and #167 (dependency bumps), 2026-12-01.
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
 * TypeScript pass, so the TypeScript rules never see shell text.
 */
import type { Finding } from "../domain/Finding";
import type { Rule, RuleContext } from "../domain/Rule";
import { normalizePosixPath as posix } from "../infra/PosixPath";

type TextAst = { getText(): string };

function textOf(ctx: RuleContext): string {
  return (ctx.ast as TextAst).getText();
}

function isComment(line: string): boolean {
  return /^\s*#/.test(line);
}

/** Remove SQL line comments and block comments so a comment cannot satisfy a rule. */
function stripSqlComments(sql: string): string {
  return sql.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/--[^\n]*/g, " ");
}

export const ShellSubstitutionFailOpenRule: Rule = {
  name: "lessons-20261201-shell-substitution-fail-open",
  languages: ["sh"],
  check: (ctx: RuleContext) => {
    if (!/\.sh$/.test(ctx.filePath)) return [];
    const lines = textOf(ctx).split("\n");
    const findings: Finding[] = [];
    lines.forEach((line, i) => {
      if (isComment(line)) return;
      if (!/\$\(\s*git\b[^)]*2>\/dev\/null/.test(line)) return;
      const nearby = lines.slice(i + 1, i + 4);
      // A lookup whose captured variable is checked for empty and exits nonzero is guarded:
      // the empty value cannot reach the exit 0. Only an unguarded lookup fails open.
      const assigned = /^\s*\\?"?([A-Za-z_]\w*)=/.exec(line)?.[1];
      const guarded =
        assigned !== undefined &&
        nearby.some((l) => /\[\s*-z\b/.test(l) && l.includes(assigned) && /\bexit\s+[1-9]\b/.test(l));
      if (!guarded && nearby.some((l) => /\bexit\s+0\b/.test(l))) {
        findings.push({
          file: posix(ctx.filePath),
          severity: "high",
          title: "Shell: git lookup failure suppressed, then exit 0",
          why: "A failed `git` lookup inside $(...) with 2>/dev/null produces an empty value, and the following exit 0 lets the check pass. The gate fails open (PR #165 F1).",
          fix: "Capture the failure and exit nonzero, or name the reason on stderr. Test the failure path with a marker file that proves the guarded step did not run.",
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
        fix: "Take the main worktree from `git worktree list --porcelain` (first entry), and test an external git dir with `git init --separate-git-dir`.",
      });
    });
    return findings;
  },
};

/**
 * PiiColumnWithoutRetentionRule. An email column is accepted only when the same
 * migration deletes from the table that holds it and names a purge, erasure or
 * retention mechanism. An unrelated delete does not satisfy it. Comments are stripped,
 * so a comment cannot satisfy it. A migration with no identifiable table fails closed.
 * Known limit: the check confirms that a delete exists for this table, not that its
 * window or predicate is correct; that is a review item.
 */
export const PiiColumnWithoutRetentionRule: Rule = {
  name: "lessons-20261201-pii-column-without-retention",
  languages: ["sql"],
  check: (ctx: RuleContext) => {
    if (!/\.sql$/.test(ctx.filePath)) return [];
    const code = stripSqlComments(textOf(ctx));
    if (!/\b(buyer_email|email)\s+(text|citext|varchar)\b/i.test(code)) return [];
    // The mechanism must delete from the same table that holds the column, and must be code
    // in the migration (not a comment). A migration that does not name its table fails closed.
    const table = /\bcreate\s+table\s+(?:if\s+not\s+exists\s+)?(?:public\.)?(\w+)/i.exec(code)?.[1];
    if (table) {
      const deletesTable = new RegExp(`\\bdelete\\s+from\\s+(?:public\\.)?${table}\\b`, "i").test(code);
      const keyword = /\bpurge|\berasur|\bretention/i.test(code);
      if (deletesTable && keyword) return [];
    }
    return [{
      file: posix(ctx.filePath),
      severity: "high",
      title: "Personal email column without a retention or erasure mechanism",
      why: "The migration stores an email address and contains no code that deletes, purges or erases it. The data then has no end date (PR #167 F2; GDPR Art. 5(1)(e) storage limitation).",
      fix: "Add the retention mechanism in the same migration: a purge function or pg_cron job, plus an erasure path. Record the retention window in the settings registry.",
    }];
  },
};
