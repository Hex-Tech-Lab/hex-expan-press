import { describe, expect, it } from "vitest";
import {
  CommonDirParentAsCheckoutRule,
  GeneratedShellSingleQuotedInterpolationRule,
  PiiColumnWithoutRetentionRule,
  ShellSubstitutionFailOpenRule,
} from "../lessons-20261201";

const run = (rule: { check: (ctx: never) => unknown[] }, filePath: string, text: string) =>
  rule.check({ filePath, ast: { getText: () => text } } as never) as Array<{ title: string }>;

describe("ShellSubstitutionFailOpenRule (PR #165 F1)", () => {
  it("flags a suppressed git lookup followed by exit 0", () => {
    const sh = [
      'RUNTIME_COMMON="$(git rev-parse --path-format=absolute --git-common-dir 2>/dev/null || true)"',
      "[ \"$RUNTIME_COMMON\" = '/x' ] || exit 0",
    ].join("\n");
    expect(run(ShellSubstitutionFailOpenRule, "scripts/install_commit_guard.sh", sh)).toHaveLength(1);
  });

  it("does not flag a lookup that fails closed", () => {
    const sh = 'TOP="$(git rev-parse --show-toplevel 2>/dev/null)" || exit 1\necho "$TOP"';
    expect(run(ShellSubstitutionFailOpenRule, "scripts/x.sh", sh)).toHaveLength(0);
  });

  it("does not flag a suppressed lookup whose variable is checked for empty and exits nonzero", () => {
    // The generated-hook shape: the empty value is caught by an explicit -z check that exits 1.
    const sh = [
      'RUNTIME_COMMON="$(git rev-parse --path-format=absolute --git-common-dir 2>/dev/null || true)"',
      'if [ -z "$RUNTIME_COMMON" ]; then echo "blocking" >&2; exit 1; fi',
      "[ \"$RUNTIME_COMMON\" = '/x' ] || exit 0",
    ].join("\n");
    expect(run(ShellSubstitutionFailOpenRule, "scripts/install_commit_guard.sh", sh)).toHaveLength(0);
  });

  it("still flags when the empty check exits 0 (the guard itself fails open)", () => {
    const sh = [
      'RUNTIME_COMMON="$(git rev-parse --path-format=absolute --git-common-dir 2>/dev/null || true)"',
      'if [ -z "$RUNTIME_COMMON" ]; then echo "skipped" >&2; exit 0; fi',
    ].join("\n");
    expect(run(ShellSubstitutionFailOpenRule, "scripts/install_commit_guard.sh", sh)).toHaveLength(1);
  });

  it("does not run on a TypeScript file even if the text matches", () => {
    const text = 'const a = $(git x 2>/dev/null)\nexit 0';
    expect(run(ShellSubstitutionFailOpenRule, "scripts/x.ts", text)).toHaveLength(0);
  });
});

describe("GeneratedShellSingleQuotedInterpolationRule (PR #165 F2)", () => {
  it("flags an install-time path placed inside single quotes in generated shell", () => {
    const line = "[ \\\"\\$RUNTIME_COMMON\\\" = '$INSTALL_COMMON' ] || exit 0";
    expect(run(GeneratedShellSingleQuotedInterpolationRule, "scripts/install_commit_guard.sh", line)).toHaveLength(1);
  });

  it("does not flag a double-quoted expansion in ordinary shell", () => {
    const sh = 'printf "%s\\n" "$BODY"';
    expect(run(GeneratedShellSingleQuotedInterpolationRule, "scripts/x.sh", sh)).toHaveLength(0);
  });
});

describe("CommonDirParentAsCheckoutRule (PR #165 F3)", () => {
  it("flags the parent of the common dir used as the checkout root in shell", () => {
    const sh = 'FALLBACK_REPO="$(cd "$(dirname "$COMMON_DIR")" && pwd)"';
    expect(run(CommonDirParentAsCheckoutRule, "scripts/install_commit_guard.sh", sh)).toHaveLength(1);
  });

  it("flags the parent of the common dir used as the checkout root in Python", () => {
    const py = 'return pathlib.Path(common_dir).parent / ".env"';
    expect(run(CommonDirParentAsCheckoutRule, "scripts/jev.py", py)).toHaveLength(1);
  });

  it("does not flag a checkout root read from git worktree list", () => {
    const sh = "MAIN=$(git worktree list --porcelain | head -n 1 | cut -d' ' -f2)";
    expect(run(CommonDirParentAsCheckoutRule, "scripts/install_commit_guard.sh", sh)).toHaveLength(0);
  });

  it("ignores a commented-out line", () => {
    expect(run(CommonDirParentAsCheckoutRule, "scripts/x.py", "# parent of common_dir")).toHaveLength(0);
  });
});

describe("PiiColumnWithoutRetentionRule (PR #167 F2)", () => {
  it("flags a buyer email column with no deletion or retention code", () => {
    const sql = "create table public.sale_contacts (id uuid primary key, buyer_email text not null);";
    expect(run(PiiColumnWithoutRetentionRule, "supabase/migrations/20261201000000_x.sql", sql)).toHaveLength(1);
  });

  it("does not flag when the same migration contains a purge mechanism", () => {
    const sql = [
      "create table public.sale_contacts (id uuid primary key, buyer_email text not null);",
      "create function public.purge_expired_sale_contacts() returns void language sql as $$",
      "  delete from public.sale_contacts where created_at < now() - interval '3 years';",
      "$$;",
    ].join("\n");
    expect(run(PiiColumnWithoutRetentionRule, "supabase/migrations/20261201000000_x.sql", sql)).toHaveLength(0);
  });

  it("still flags when the only delete targets an unrelated table (audit: PII suppression scope)", () => {
    const sql = [
      "create table public.sale_contacts (id uuid primary key, buyer_email text not null);",
      "create function public.purge_old_sessions() returns void language sql as $$",
      "  delete from public.sessions where created_at < now() - interval '30 days';",
      "$$;",
    ].join("\n");
    expect(run(PiiColumnWithoutRetentionRule, "supabase/migrations/20261201000000_x.sql", sql)).toHaveLength(1);
  });

  it("still flags when retention appears only in a comment", () => {
    const sql = [
      "-- retention: purge after 3 years (not implemented)",
      "create table public.sale_contacts (id uuid primary key, buyer_email text not null);",
    ].join("\n");
    expect(run(PiiColumnWithoutRetentionRule, "supabase/migrations/20261201000000_x.sql", sql)).toHaveLength(1);
  });

  it("does not run on a non-SQL file", () => {
    const text = "buyer_email text";
    expect(run(PiiColumnWithoutRetentionRule, "scripts/x.ts", text)).toHaveLength(0);
  });
});
