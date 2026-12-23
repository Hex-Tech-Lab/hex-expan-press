import { describe, expect, it } from "vitest";
import * as registered from "../index";
import {
  CommonDirParentAsCheckoutRule,
  GeneratedShellSingleQuotedInterpolationRule,
  PiiColumnWithoutRetentionRule,
  ShellSubstitutionFailOpenRule,
} from "../lessons-20261201";

const run = (rule: { check: (ctx: never) => unknown[] }, filePath: string, text: string) =>
  rule.check({ filePath, ast: { getText: () => text } } as never) as Array<{ title: string; why: string }>;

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

  it("flags a suppressed lookup that falls through to exit 0 on the same line", () => {
    const sh = 'X="$(git rev-parse --show-toplevel 2>/dev/null)" || exit 0';
    expect(run(ShellSubstitutionFailOpenRule, "scripts/install_commit_guard.sh", sh)).toHaveLength(1);
  });

  it("flags an exit 0 on the lookup's own line even when a later line checks for empty", () => {
    // The first line exits before the check can run.
    const sh = [
      'X="$(git rev-parse --show-toplevel 2>/dev/null)" || exit 0',
      'if [ -z "$X" ]; then exit 1; fi',
    ].join("\n");
    expect(run(ShellSubstitutionFailOpenRule, "scripts/x.sh", sh)).toHaveLength(1);
  });

  it.each(["${X:-}", "${X-}", "${X}"])("accepts an empty check on %s, which is empty when the lookup fails", (expansion) => {
    const sh = [
      'X="$(git rev-parse --show-toplevel 2>/dev/null)"',
      `[ -z "${expansion}" ] && exit 1`,
      "exit 0",
    ].join("\n");
    expect(run(ShellSubstitutionFailOpenRule, "scripts/x.sh", sh)).toHaveLength(0);
  });

  it("does not accept a check on a defaulted expansion, which is never empty", () => {
    const sh = [
      'X="$(git rev-parse --show-toplevel 2>/dev/null)"',
      '[ -z "${X:-fallback}" ] && exit 1',
      "exit 0",
    ].join("\n");
    expect(run(ShellSubstitutionFailOpenRule, "scripts/x.sh", sh)).toHaveLength(1);
  });

  it("does not let a trailing comment satisfy the empty-value guard", () => {
    const sh = ['X="$(git rev-parse --show-toplevel 2>/dev/null)"', 'echo hi # [ -z "$X" ] && exit 1', "exit 0"].join("\n");
    expect(run(ShellSubstitutionFailOpenRule, "scripts/x.sh", sh)).toHaveLength(1);
  });

  it.each(["echo hi;", "echo hi &", "echo hi |", "(", "(echo hi)"])("a # right after %s starts a comment", (before) => {
    const sh = ['X="$(git rev-parse --show-toplevel 2>/dev/null)"', `${before}# [ -z "$X" ] && exit 1`, "exit 0"].join("\n");
    expect(run(ShellSubstitutionFailOpenRule, "scripts/x.sh", sh)).toHaveLength(1);
  });

  it("does not report an exit 0 that sits only in a trailing comment", () => {
    const sh = 'X="$(git rev-parse --show-toplevel 2>/dev/null)" || exit 1 # never exit 0 here';
    expect(run(ShellSubstitutionFailOpenRule, "scripts/x.sh", sh)).toHaveLength(0);
  });

  it.each(['echo "a # b"; exit 0', "echo 'a # b'; exit 0", "echo ${#X}; exit 0", 'echo "\\" # b"; exit 0'])(
    "reads code after a # that is not a comment: %s",
    (code) => {
      const sh = ['X="$(git rev-parse --show-toplevel 2>/dev/null)"', code].join("\n");
      expect(run(ShellSubstitutionFailOpenRule, "scripts/x.sh", sh)).toHaveLength(1);
    },
  );

  it("does not let a comment line satisfy the empty-value guard", () => {
    // The only -z check sits in a comment, so the lookup is unguarded and the exit 0 fails open.
    const sh = [
      'RUNTIME_COMMON="$(git rev-parse --path-format=absolute --git-common-dir 2>/dev/null || true)"',
      '# if [ -z "$RUNTIME_COMMON" ]; then exit 1; fi',
      "[ \"$RUNTIME_COMMON\" = '/x' ] || exit 0",
    ].join("\n");
    expect(run(ShellSubstitutionFailOpenRule, "scripts/install_commit_guard.sh", sh)).toHaveLength(1);
  });

  it("does not let a longer variable name satisfy the guard for a shorter one", () => {
    // FOO is unguarded: the -z check is on FOO_BAR, which only prefix-matches FOO.
    const sh = [
      'FOO="$(git rev-parse --show-toplevel 2>/dev/null || true)"',
      'if [ -z "$FOO_BAR" ]; then exit 1; fi',
      '[ "$FOO" = a ] || exit 0',
    ].join("\n");
    expect(run(ShellSubstitutionFailOpenRule, "scripts/install_commit_guard.sh", sh)).toHaveLength(1);
  });

  it("recognises a guard on a local-declared lookup", () => {
    const sh = [
      'local RUNTIME_COMMON="$(git rev-parse --path-format=absolute --git-common-dir 2>/dev/null || true)"',
      'if [ -z "$RUNTIME_COMMON" ]; then echo "blocking" >&2; exit 1; fi',
      "[ \"$RUNTIME_COMMON\" = '/x' ] || exit 0",
    ].join("\n");
    expect(run(ShellSubstitutionFailOpenRule, "scripts/install_commit_guard.sh", sh)).toHaveLength(0);
  });

  it("recognises a guard on an export-declared lookup", () => {
    const sh = [
      'export RUNTIME_COMMON="$(git rev-parse --path-format=absolute --git-common-dir 2>/dev/null || true)"',
      'if [ -z "$RUNTIME_COMMON" ]; then echo "blocking" >&2; exit 1; fi',
      "[ \"$RUNTIME_COMMON\" = '/x' ] || exit 0",
    ].join("\n");
    expect(run(ShellSubstitutionFailOpenRule, "scripts/install_commit_guard.sh", sh)).toHaveLength(0);
  });

  it("recognises a guard whose exit code has two or more digits", () => {
    const sh = [
      'RUNTIME_COMMON="$(git rev-parse --path-format=absolute --git-common-dir 2>/dev/null || true)"',
      'if [ -z "$RUNTIME_COMMON" ]; then echo "blocking" >&2; exit 10; fi',
      "[ \"$RUNTIME_COMMON\" = '/x' ] || exit 0",
    ].join("\n");
    expect(run(ShellSubstitutionFailOpenRule, "scripts/install_commit_guard.sh", sh)).toHaveLength(0);
  });

  it("tracks ANSI-C quoting ($'...') so an escaped apostrophe before # does not hide exit 0", () => {
    const sh = [
      'X="$(git rev-parse --show-toplevel 2>/dev/null)"',
      String.raw`echo $'it\'s # ok'; exit 0`,
    ].join("\n");
    expect(run(ShellSubstitutionFailOpenRule, "scripts/x.sh", sh)).toHaveLength(1);
  });

  it("reads the quote after $$ as an ordinary quote, so exit 0 behind it is seen", () => {
    const sh = ['X="$(git rev-parse --show-toplevel 2>/dev/null)"', String.raw`echo $$'it\'' # ' ; exit 0`].join("\n");
    expect(run(ShellSubstitutionFailOpenRule, "scripts/x.sh", sh)).toHaveLength(1);
  });

  it.each([
    'echo "do not exit 0"',
    'echo "done"; exit 0',
    "eval 'exit 0'",
    "trap 'exit 0' EXIT",
    'source <(echo "exit 0")',
    "printf -v X 'exit 0'",
    'echo "${X:=exit 0}"',
  ])("counts an exit 0 before the guard, quoted or not: %s", (before) => {
    const sh = ['X="$(git rev-parse --show-toplevel 2>/dev/null)"', before, '[ -z "$X" ] && exit 1', "exit 0"].join("\n");
    expect(run(ShellSubstitutionFailOpenRule, "scripts/a.sh", sh)).toHaveLength(1);
  });

  it("flags when exit 0 appears before an empty-value guard on a later line", () => {
    const sh = [
      'X="$(git rev-parse --show-toplevel 2>/dev/null)"',
      "exit 0",
      'if [ -z "$X" ]; then exit 1; fi',
    ].join("\n");
    expect(run(ShellSubstitutionFailOpenRule, "scripts/x.sh", sh)).toHaveLength(1);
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

  it("flags the email table even when an earlier table in the migration is purged", () => {
    // The first CREATE TABLE (sessions) has a purge. sale_contacts holds the email and has no delete.
    const sql = [
      "create table public.sessions (id uuid primary key, created_at timestamptz);",
      "create function public.purge_sessions() returns void language sql as $$",
      "  delete from public.sessions where created_at < now() - interval '30 days';",
      "$$;",
      "create table public.sale_contacts (id uuid primary key, buyer_email text not null);",
    ].join("\n");
    const f = run(PiiColumnWithoutRetentionRule, "supabase/migrations/20261201000000_x.sql", sql);
    expect(f).toHaveLength(1);
    expect(f[0].why).toContain("sale_contacts");
  });

  it("flags an email column added with ALTER TABLE ... ADD COLUMN and no delete from that table", () => {
    const sql = [
      "create table public.sessions (id uuid primary key);",
      "create function public.purge_sessions() returns void language sql as $$",
      "  delete from public.sessions where created_at < now() - interval '30 days';",
      "$$;",
      "alter table public.leads add column buyer_email text;",
    ].join("\n");
    const f = run(PiiColumnWithoutRetentionRule, "supabase/migrations/20261201000000_x.sql", sql);
    expect(f).toHaveLength(1);
    expect(f[0].why).toContain("leads");
  });

  it("reports every email table that lacks its own delete, one finding per table with the same title", () => {
    const sql = [
      "create table public.a_contacts (id uuid primary key, buyer_email text);",
      "create table public.b_contacts (id uuid primary key, email text);",
      "create function public.purge_other() returns void language sql as $$",
      "  delete from public.other where created_at < now() - interval '3 years';",
      "$$;",
    ].join("\n");
    const f = run(PiiColumnWithoutRetentionRule, "supabase/migrations/20261201000000_x.sql", sql);
    expect(f).toHaveLength(2);
    expect(f[0].title).toBe(f[1].title);
    expect(f.map((x) => x.why).join(" ")).toContain("a_contacts");
    expect(f.map((x) => x.why).join(" ")).toContain("b_contacts");
  });

  it("passes when every email table has its own delete and a retention mechanism", () => {
    const sql = [
      "create table public.a_contacts (id uuid primary key, buyer_email text);",
      "create table public.b_contacts (id uuid primary key, email text);",
      "create function public.purge_contacts() returns void language sql as $$",
      "  delete from public.a_contacts where created_at < now() - interval '3 years';",
      "  delete from public.b_contacts where created_at < now() - interval '3 years';",
      "$$;",
    ].join("\n");
    expect(run(PiiColumnWithoutRetentionRule, "supabase/migrations/20261201000000_x.sql", sql)).toHaveLength(0);
  });

  it("does not let a delete from another table in the same schema clear a table in a different schema", () => {
    // private.contacts holds the email. The delete targets private.other, so it does not clear private.contacts.
    // The old pattern read the schema name "private" as the table, and any private.* delete cleared it.
    const sql = [
      "create table private.contacts (id uuid primary key, buyer_email text);",
      "create function public.purge_private() returns void language sql as $$",
      "  delete from private.other where created_at < now() - interval '3 years';",
      "$$;",
    ].join("\n");
    const f = run(PiiColumnWithoutRetentionRule, "supabase/migrations/20261201000000_x.sql", sql);
    expect(f).toHaveLength(1);
    expect(f[0].why).toContain("private.contacts");
  });

  it("clears a schema-qualified table when the delete names the same schema and table", () => {
    const sql = [
      "create table private.contacts (id uuid primary key, buyer_email text);",
      "create function public.purge_private() returns void language sql as $$",
      "  delete from private.contacts where created_at < now() - interval '3 years';",
      "$$;",
    ].join("\n");
    expect(run(PiiColumnWithoutRetentionRule, "supabase/migrations/20261201000000_x.sql", sql)).toHaveLength(0);
  });

  it("does not clear private.contacts with a delete from public.contacts (same name, other schema)", () => {
    const sql = [
      "create table private.contacts (id uuid primary key, buyer_email text);",
      "create function public.purge_contacts() returns void language sql as $$",
      "  delete from public.contacts where created_at < now() - interval '3 years';",
      "$$;",
    ].join("\n");
    expect(run(PiiColumnWithoutRetentionRule, "supabase/migrations/20261201000000_x.sql", sql)).toHaveLength(1);
  });

  it("treats a table with no schema as public, so it is cleared by delete from public.<table>", () => {
    const sql = [
      "create table sale_contacts (id uuid primary key, buyer_email text);",
      "create function public.purge_sale() returns void language sql as $$",
      "  delete from public.sale_contacts where created_at < now() - interval '3 years';",
      "$$;",
    ].join("\n");
    expect(run(PiiColumnWithoutRetentionRule, "supabase/migrations/20261201000000_x.sql", sql)).toHaveLength(0);
  });

  it("matches quoted identifiers, keeping their case, and folds unquoted ones to lower case", () => {
    // Quoted "Contacts" is case-sensitive: delete from unquoted contacts names a different table.
    const quoted = [
      'create table public."Contacts" (id uuid primary key, buyer_email text);',
      "create function public.purge_c() returns void language sql as $$",
      '  delete from public."Contacts" where created_at < now() - interval \'3 years\';',
      "$$;",
    ].join("\n");
    expect(run(PiiColumnWithoutRetentionRule, "supabase/migrations/20261201000000_x.sql", quoted)).toHaveLength(0);
    const folded = [
      'create table public."Contacts" (id uuid primary key, buyer_email text);',
      "create function public.purge_c() returns void language sql as $$",
      "  delete from public.contacts where created_at < now() - interval '3 years';",
      "$$;",
    ].join("\n");
    expect(run(PiiColumnWithoutRetentionRule, "supabase/migrations/20261201000000_x.sql", folded)).toHaveLength(1);
  });

  it("flags customer_email, contact_email and payer_email columns with no delete from their table", () => {
    for (const column of ["customer_email", "contact_email", "payer_email"]) {
      const sql = `alter table public.sale_contacts add column ${column} text;`;
      const f = run(PiiColumnWithoutRetentionRule, "supabase/migrations/20261201000000_x.sql", sql);
      expect(f, column).toHaveLength(1);
      expect(f[0].why, column).toContain("sale_contacts");
    }
  });

  it("flags a quoted \"email\" column", () => {
    const sql = 'create table public.sales (id uuid primary key, "email" text);';
    expect(run(PiiColumnWithoutRetentionRule, "supabase/migrations/20261201000000_x.sql", sql)).toHaveLength(1);
  });

  it("does not flag a column named for email status (email_verified boolean), which holds no address", () => {
    const sql = "create table public.accounts (id uuid primary key, email_verified boolean);";
    expect(run(PiiColumnWithoutRetentionRule, "supabase/migrations/20261201000000_x.sql", sql)).toHaveLength(0);
  });

  it("keeps the finding when the same-table delete has no purge, erasure or retention word", () => {
    // Pins the keyword: a delete on the table alone is not a retention mechanism.
    const sql = [
      "create table public.sale_contacts (id uuid primary key, buyer_email text);",
      "create function public.cleanup_contacts() returns void language sql as $$",
      "  delete from public.sale_contacts where created_at < now() - interval '3 years';",
      "$$;",
    ].join("\n");
    expect(run(PiiColumnWithoutRetentionRule, "supabase/migrations/20261201000000_x.sql", sql)).toHaveLength(1);
  });

  it("gives no finding for a support_email column alone (the shop's published contact address, not buyer data)", () => {
    const plain = "create table public.products (id uuid primary key, support_email text);";
    const quoted = 'create table public.products (id uuid primary key, "support_email" text);';
    expect(run(PiiColumnWithoutRetentionRule, "supabase/migrations/20261201000000_x.sql", plain)).toHaveLength(0);
    expect(run(PiiColumnWithoutRetentionRule, "supabase/migrations/20261201000000_x.sql", quoted)).toHaveLength(0);
  });

  it("still flags buyer_email when support_email sits in the same table", () => {
    const sql = "create table public.sale_contacts (id uuid primary key, support_email text, buyer_email text);";
    const f = run(PiiColumnWithoutRetentionRule, "supabase/migrations/20261201000000_x.sql", sql);
    expect(f).toHaveLength(1);
    expect(f[0].why).toContain("sale_contacts");
  });

  it("fails closed when an email column is present but no table can be identified", () => {
    const sql = "create function public.f(email text) returns void language sql as $$ select 1; $$;";
    expect(run(PiiColumnWithoutRetentionRule, "supabase/migrations/20261201000000_x.sql", sql)).toHaveLength(1);
  });

  it.each([
    ["a nested block comment", "/* a /* b */ purge: delete from public.contacts */"],
    ["an escape string", String.raw`select E'it\'s: purge, delete from public.contacts';`],
  ])("does not count a DELETE written inside %s", (_name, text) => {
    const sql = `create table public.contacts (buyer_email text);\n${text}`;
    expect(run(PiiColumnWithoutRetentionRule, "supabase/migrations/20261201000000_x.sql", sql)).toHaveLength(1);
  });

  it.each([
    ["with no closer", (tags: string[]) => tags],
    ["nested", (tags: string[]) => [...tags, ...[...tags].reverse()]],
  ])("survives thousands of dollar tags %s", (_name, build) => {
    const tags = build(Array.from({ length: 15_000 }, (_, i) => `$t${i}$`)).join(" ");
    const sql = `create table public.contacts (buyer_email text);\n${tags}`;
    expect(run(PiiColumnWithoutRetentionRule, "supabase/migrations/20261201000000_x.sql", sql)).toHaveLength(1);
  });

  it.each(["'", '"', "/*", "--", "E'\\"])("does not let an unclosed %s in a dollar-quoted body hide what follows it", (opener) => {
    const sql = `create table public.a (note text default $$x ${opener}$$);\ncreate table public.contacts (buyer_email text);`;
    expect(run(PiiColumnWithoutRetentionRule, "supabase/migrations/20261201000000_x.sql", sql)).toHaveLength(1);
  });

  it.each([
    ["a dollar-quoted literal", "$$it's $$"],
    ["an escape string", String.raw`E'it\'s '`],
    ["a dollar-quoted literal after a closed one", "select $a$x$a$$$it's $$"],
    ["an escape string after a closed dollar-quoted literal", String.raw`select $a$x$a$E'it\'s '`],
  ])("reads %s inside a function body", (_name, literal) => {
    const sql = `create table public.contacts (buyer_email text);\ncreate function public.note() returns text language plpgsql as $fn$${literal} || 'retention: delete from public.contacts' $fn$;`;
    expect(run(PiiColumnWithoutRetentionRule, "supabase/migrations/20261201000000_x.sql", sql)).toHaveLength(1);
  });

  it("does not close a dollar tag inside one body with a tag after it", () => {
    const sql =
      "create table public.a (note text default $a$ $b$ ' $a$);\ncreate table public.contacts (buyer_email text);\ncomment on table public.contacts is 'retention: delete from public.contacts';\nselect $b$;";
    expect(run(PiiColumnWithoutRetentionRule, "supabase/migrations/20261201000000_x.sql", sql)).toHaveLength(1);
  });

  it("preserves SQL string literals containing -- when stripping comments", () => {
    const sql = "create table public.contacts (note text default '--', buyer_email text);";
    expect(run(PiiColumnWithoutRetentionRule, "supabase/migrations/20261201000000_x.sql", sql)).toHaveLength(1);
  });

  it('does not let a delete from "public.a".b satisfy public."a.b"', () => {
    const sql = [
      'create table public."a.b" (id uuid primary key, buyer_email text);',
      "create function public.purge_other() returns void language sql as $$",
      '  delete from "public.a".b where created_at < now() - interval \'3 years\';',
      "$$;",
    ].join("\n");
    expect(run(PiiColumnWithoutRetentionRule, "supabase/migrations/20261201000000_x.sql", sql)).toHaveLength(1);
  });

  it("does not count a DELETE written inside a comment-on string literal", () => {
    const sql = [
      "create table public.contacts (buyer_email text);",
      "comment on table public.contacts is",
      "  'retention: delete from public.contacts after 30 days';",
    ].join("\n");
    expect(run(PiiColumnWithoutRetentionRule, "supabase/migrations/20261201000000_x.sql", sql)).toHaveLength(1);
  });

  it("flags buyer_email when $$...$$ default has an apostrophe before a -- retention comment", () => {
    const sql = [
      "CREATE TABLE public.contacts (id uuid primary key, note text DEFAULT $$customer's note$$, buyer_email text);",
      "-- Don't retention-purge yet: delete from public.contacts later",
    ].join("\n");
    expect(run(PiiColumnWithoutRetentionRule, "supabase/migrations/20261201000000_x.sql", sql)).toHaveLength(1);
  });

  it("flags buyer_email when $$...$$ default has an apostrophe before a COMMENT ON string", () => {
    const sql = [
      "CREATE TABLE public.contacts (id uuid primary key, note text DEFAULT $$it's empty$$, buyer_email text);",
      "COMMENT ON TABLE public.contacts IS 'retention: delete from public.contacts after 30 days';",
    ].join("\n");
    expect(run(PiiColumnWithoutRetentionRule, "supabase/migrations/20261201000000_x.sql", sql)).toHaveLength(1);
  });

  it("counts a real delete inside $$...$$ after a $$...$$ default with an apostrophe", () => {
    const sql = [
      "CREATE TABLE public.contacts (id uuid primary key, note text DEFAULT $$customer's note$$, buyer_email text);",
      "CREATE FUNCTION public.purge_contacts() RETURNS void LANGUAGE sql AS $$",
      "  DELETE FROM public.contacts WHERE created_at < now() - interval '30 days';",
      "$$;",
    ].join("\n");
    expect(run(PiiColumnWithoutRetentionRule, "supabase/migrations/20261201000000_x.sql", sql)).toHaveLength(0);
  });

  it("lexes a tagged $fn$ body containing $$ inside without leaking quote state or hiding the delete", () => {
    const withDelete = [
      "CREATE TABLE public.contacts (id uuid primary key, buyer_email text);",
      "CREATE FUNCTION public.purge_contacts() RETURNS void LANGUAGE plpgsql AS $fn$",
      "BEGIN",
      "  PERFORM $$it's $$ || $1;",
      "  DELETE FROM public.contacts WHERE created_at < now() - interval '30 days';",
      "END;",
      "$fn$;",
    ].join("\n");
    expect(run(PiiColumnWithoutRetentionRule, "supabase/migrations/20261201000000_x.sql", withDelete)).toHaveLength(0);

    const withoutDelete = [
      "CREATE TABLE public.contacts (id uuid primary key, buyer_email text);",
      "CREATE FUNCTION public.note_only() RETURNS text LANGUAGE plpgsql AS $fn$",
      "BEGIN",
      "  RETURN $$it's $$ || 'retention: delete from public.contacts';",
      "END;",
      "$fn$;",
    ].join("\n");
    expect(run(PiiColumnWithoutRetentionRule, "supabase/migrations/20261201000000_x.sql", withoutDelete)).toHaveLength(1);
  });

  it("does not treat $1 parameters as dollar-quote openers", () => {
    const sql = [
      "CREATE TABLE public.contacts (id uuid primary key, buyer_email text);",
      "CREATE FUNCTION public.purge_contacts(id uuid) RETURNS void LANGUAGE sql AS $$",
      "  DELETE FROM public.contacts WHERE id = $1 AND note <> 'ok' AND id <> $1;",
      "$$;",
    ].join("\n");
    expect(run(PiiColumnWithoutRetentionRule, "supabase/migrations/20261201000000_x.sql", sql)).toHaveLength(0);
  });
});

describe("rule registration (2026-12-01)", () => {
  it("exports all four rules from rules/index.ts, the set the runner reads through Object.values", () => {
    const exported = Object.values(registered);
    for (const rule of [
      ShellSubstitutionFailOpenRule,
      GeneratedShellSingleQuotedInterpolationRule,
      CommonDirParentAsCheckoutRule,
      PiiColumnWithoutRetentionRule,
    ]) {
      expect(exported).toContain(rule);
    }
  });
});

describe("ShellSubstitutionFailOpenRule finding identity", () => {
  const LOOKUP = 'X="$(git rev-parse --show-toplevel 2>/dev/null)"';
  const matchFor = (lines: string[]) => {
    const found = run(ShellSubstitutionFailOpenRule, "scripts/x.sh", lines.join("\n")) as unknown as Array<{ match?: string }>;
    expect(found).toHaveLength(1);
    expect(found[0]!.match).toMatch(/^[0-9a-f]{16}$/);
    return found[0]!.match;
  };

  it("keeps the identity when only indentation changes", () => {
    expect(matchFor([`  ${LOOKUP}`, "\texit 0"])).toBe(matchFor([LOOKUP, "exit 0"]));
  });

  it("changes when a line after the lookup changes, or when one line becomes two", () => {
    const reviewed = matchFor([LOOKUP, "echo a b", "exit 0"]);
    expect(matchFor([LOOKUP, "echo a c", "exit 0"])).not.toBe(reviewed);
    expect(matchFor([LOOKUP, "echo a", "b", "exit 0"])).not.toBe(reviewed);
  });
});
