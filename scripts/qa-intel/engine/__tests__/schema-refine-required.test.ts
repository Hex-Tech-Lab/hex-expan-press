// SchemaContractRule: a .refine() on a field is flagged only when the field's base schema can accept an absent value.
// A strict required base (z.number(), z.string(), ...) already rejects a missing value before any refine runs.
import { describe, test, expect } from 'vitest';
import { Project } from 'ts-morph';
import type { Rule, RuleContext } from '../domain/Rule';
import { SchemaContractRule } from '../rules/architecture';

const project = new Project({ useInMemoryFileSystem: true, skipLoadingLibFiles: true });

function check(rule: Rule, filePath: string, code: string) {
  const sf = project.createSourceFile(filePath, code, { overwrite: true });
  const ctx: RuleContext = { filePath, ast: sf, allFiles: [filePath] };
  return rule.check(ctx);
}

const REFINE_TITLE = 'Schema: Refinement on required field may reject valid requests';

function schema(field: string): string {
  return ["import { z } from 'zod';", `export const S = z.object({ amount: ${field} });`].join('\n');
}

describe('SchemaContractRule: refinement on required fields', () => {
  test('does not flag a refine on a strict required number (the cent-exact money check)', () => {
    const findings = check(SchemaContractRule, 'payments/src/ledger.ts',
      schema("z.number().finite().min(0).max(99999999.99).refine((n) => Number.isInteger(n * 100), { message: 'cent' })"));
    expect(findings.filter((f) => f.title === REFINE_TITLE)).toHaveLength(0);
  });

  test('does not flag a refine on a strict required string', () => {
    const findings = check(SchemaContractRule, 'payments/src/x.ts',
      schema("z.string().min(1).email().refine((v) => v.endsWith('@example.com'), { message: 'domain' })"));
    expect(findings.filter((f) => f.title === REFINE_TITLE)).toHaveLength(0);
  });

  test('still flags a refine on z.any(), which accepts a missing value', () => {
    const findings = check(SchemaContractRule, 'payments/src/x.ts',
      schema("z.any().refine((v) => v !== null, { message: 'set' })"));
    expect(findings.filter((f) => f.title === REFINE_TITLE)).toHaveLength(1);
  });

  test('still flags a refine on z.unknown()', () => {
    const findings = check(SchemaContractRule, 'payments/src/x.ts',
      schema("z.unknown().refine((v) => v !== undefined, { message: 'set' })"));
    expect(findings.filter((f) => f.title === REFINE_TITLE)).toHaveLength(1);
  });

  test('still flags a refine on a union that can be undefined', () => {
    const findings = check(SchemaContractRule, 'payments/src/x.ts',
      schema("z.union([z.string(), z.undefined()]).refine((v) => v !== 'x', { message: 'not x' })"));
    expect(findings.filter((f) => f.title === REFINE_TITLE)).toHaveLength(1);
  });

  test('does not flag a refine that is already guarded by .optional()', () => {
    const findings = check(SchemaContractRule, 'payments/src/x.ts',
      schema("z.number().refine((n) => n > 0, { message: 'pos' }).optional()"));
    expect(findings.filter((f) => f.title === REFINE_TITLE)).toHaveLength(0);
  });

  test('does not flag a refine that is already guarded by .default()', () => {
    const findings = check(SchemaContractRule, 'payments/src/x.ts',
      schema("z.number().refine((n) => n > 0, { message: 'pos' }).default(1)"));
    expect(findings.filter((f) => f.title === REFINE_TITLE)).toHaveLength(0);
  });

  // A nullish chain accepts an absent value, so the refine can see null or undefined: it must still be flagged.
  test('still flags a refine on a strict base made nullable with .nullish()', () => {
    const findings = check(SchemaContractRule, 'payments/src/x.ts',
      schema("z.string().nullish().refine((v) => v !== undefined && v !== null, { message: 'required' })"));
    expect(findings.filter((f) => f.title === REFINE_TITLE)).toHaveLength(1);
  });

  // nullable() admits null, not undefined: zod rejects an omitted value before the refine runs (verified against zod 4.6.6).
  test('does not flag a refine on a strict base made nullable with .nullable() (zod rejects an omitted value first)', () => {
    const findings = check(SchemaContractRule, 'payments/src/x.ts',
      schema("z.number().nullable().refine((n) => n === null || n > 0, { message: 'pos' })"));
    expect(findings.filter((f) => f.title === REFINE_TITLE)).toHaveLength(0);
  });

  test('does not flag a refine after an or(z.null()) (null is not an absent value)', () => {
    const findings = check(SchemaContractRule, 'payments/src/x.ts',
      schema("z.string().or(z.null()).refine((v) => v === null || v.length > 0, { message: 'set' })"));
    expect(findings.filter((f) => f.title === REFINE_TITLE)).toHaveLength(0);
  });

  test('flags a refine after a prefault() (zod runs the refine with the fallback on absent input)', () => {
    const findings = check(SchemaContractRule, 'payments/src/x.ts',
      schema("z.string().prefault('x').refine((v) => v.length > 3, { message: 'long' })"));
    expect(findings.filter((f) => f.title === REFINE_TITLE)).toHaveLength(1);
  });

  test('flags a refine after an or(z.any()) branch (zod runs the refine with undefined)', () => {
    const findings = check(SchemaContractRule, 'payments/src/x.ts',
      schema("z.string().or(z.any()).refine((v) => v !== undefined, { message: 'set' })"));
    expect(findings.filter((f) => f.title === REFINE_TITLE)).toHaveLength(1);
  });

  test('flags a refine after an or() whose branch is optional() (the branch admits undefined)', () => {
    const findings = check(SchemaContractRule, 'payments/src/x.ts',
      schema("z.number().or(z.string().optional()).refine((v) => v !== undefined, { message: 'set' })"));
    expect(findings.filter((f) => f.title === REFINE_TITLE)).toHaveLength(1);
  });

  test('flags a refine on z.literal(undefined) (the only value is undefined, which reaches the refine)', () => {
    const findings = check(SchemaContractRule, 'payments/src/x.ts',
      schema("z.literal(undefined).refine(() => true, { message: 'never' })"));
    expect(findings.filter((f) => f.title === REFINE_TITLE)).toHaveLength(1);
  });

  test('does not flag a refine on a strict tuple, record or strictObject (each rejects an omitted value first)', () => {
    const findings = check(SchemaContractRule, 'payments/src/x.ts', [
      "import { z } from 'zod';",
      'export const S = z.object({',
      "  pair: z.tuple([z.string(), z.string()]).refine((t) => t[0] !== t[1], { message: 'distinct' }),",
      "  tags: z.record(z.string(), z.string()).refine((r) => Object.keys(r).length > 0, { message: 'tags' }),",
      "  meta: z.strictObject({ a: z.string() }).refine((m) => m.a.length > 0, { message: 'a' }),",
      '});',
    ].join('\n'));
    expect(findings.filter((f) => f.title === REFINE_TITLE)).toHaveLength(0);
  });

  // Zod short-circuits: a nullish wrapper AFTER the refine never lets an absent value reach it, so these stay clean.
  test('does not flag a refine followed by .nullish() (zod short-circuits; refine never sees an absent value)', () => {
    const findings = check(SchemaContractRule, 'payments/src/x.ts',
      schema("z.string().refine((v) => v.length > 0, { message: 'set' }).nullish()"));
    expect(findings.filter((f) => f.title === REFINE_TITLE)).toHaveLength(0);
  });

  test('does not flag a refine after a transform on a strict required base', () => {
    const findings = check(SchemaContractRule, 'payments/src/x.ts',
      schema("z.string().transform((v) => v.trim()).refine((v) => v.length > 0, { message: 'set' })"));
    expect(findings.filter((f) => f.title === REFINE_TITLE)).toHaveLength(0);
  });

  test('flags a refine after a catch on a strict required base (zod runs the refine with the fallback on absent input)', () => {
    const findings = check(SchemaContractRule, 'payments/src/x.ts',
      schema("z.string().catch('').refine((v) => v.length > 0, { message: 'set' })"));
    expect(findings.filter((f) => f.title === REFINE_TITLE)).toHaveLength(1);
  });

  test('does not flag a refine after an or() of two non-absent types (zod rejects absent input before the refine)', () => {
    const findings = check(SchemaContractRule, 'payments/src/x.ts',
      schema("z.number().or(z.string()).refine((v) => typeof v === 'number' || v.length > 0, { message: 'set' })"));
    expect(findings.filter((f) => f.title === REFINE_TITLE)).toHaveLength(0);
  });

  test('flags a refine after an or(undefined) on a strict required base (zod runs the refine with undefined)', () => {
    const findings = check(SchemaContractRule, 'payments/src/x.ts',
      schema("z.string().or(z.undefined()).refine((v) => v === undefined || v.length > 0, { message: 'set' })"));
    expect(findings.filter((f) => f.title === REFINE_TITLE)).toHaveLength(1);
  });

  // A pre-refine .optional() or .default() does not guarantee anything: the refine receives undefined or the default and can reject it.
  test('flags a refine after a pre-refine .optional() (the refine receives undefined and can reject it)', () => {
    const findings = check(SchemaContractRule, 'payments/src/x.ts',
      schema("z.number().optional().refine((n) => n !== undefined && n > 0, { message: 'pos' })"));
    expect(findings.filter((f) => f.title === REFINE_TITLE)).toHaveLength(1);
  });

  test('flags a refine after a pre-refine .default() (the refine receives the default and can reject it)', () => {
    const findings = check(SchemaContractRule, 'payments/src/x.ts',
      schema("z.number().default(0).refine((n) => n > 0, { message: 'pos' })"));
    expect(findings.filter((f) => f.title === REFINE_TITLE)).toHaveLength(1);
  });

  test('still does not flag a refine followed by .optional() when a pre-refine default is also present (wrapper after refine guarantees)', () => {
    const findings = check(SchemaContractRule, 'payments/src/x.ts',
      schema("z.number().default(1).refine((n) => n > 0, { message: 'pos' }).optional()"));
    expect(findings.filter((f) => f.title === REFINE_TITLE)).toHaveLength(0);
  });

  // F2: a branch that is literally undefined admits an omitted field, so the refine can receive undefined.
  test('flags a refine after an or(z.literal(undefined)) branch (zod passes undefined to the refine)', () => {
    const findings = check(SchemaContractRule, 'payments/src/x.ts',
      schema("z.string().or(z.literal(undefined)).refine((v) => v !== undefined, { message: 'set' })"));
    expect(findings.filter((f) => f.title === REFINE_TITLE)).toHaveLength(1);
  });

  test('flags a refine after an or() whose union member accepts undefined (nested branch, not source text)', () => {
    const findings = check(SchemaContractRule, 'payments/src/x.ts',
      schema("z.string().or(z.union([z.number(), z.undefined()])).refine((v) => v !== undefined, { message: 'set' })"));
    expect(findings.filter((f) => f.title === REFINE_TITLE)).toHaveLength(1);
  });

  test('does not flag a refine after an or() whose union members all reject undefined', () => {
    const findings = check(SchemaContractRule, 'payments/src/x.ts',
      schema("z.string().or(z.union([z.number(), z.boolean()])).refine((v) => v !== 'x', { message: 'not x' })"));
    expect(findings.filter((f) => f.title === REFINE_TITLE)).toHaveLength(0);
  });

  // F3: an invalid prefault fallback fails the base parse before the refine runs, so the refine cannot be the rejection path.
  test('does not flag a refine after a prefault whose fallback the base rejects (z.number().prefault(Number.NaN))', () => {
    const findings = check(SchemaContractRule, 'payments/src/x.ts',
      schema("z.number().prefault(Number.NaN).refine(() => false, { message: 'never' })"));
    expect(findings.filter((f) => f.title === REFINE_TITLE)).toHaveLength(0);
  });

  // CodeRabbit (PR 178, 4932950990): a local `Number` that shadows the global must not be read as the global Number.NaN.
  // The fallback then parses (it is the number 1), so the refine can receive an omitted value and the finding stands.
  test('flags a refine when a local Number shadows the global Number.NaN fallback', () => {
    const shadowed = [
      "const Number = { NaN: 1 };",
      "export const S = z.object({ amount: z.number().prefault((Number.NaN)).refine(() => false, { message: 'never' }) });",
    ].join('\n');
    const findings = check(SchemaContractRule, 'payments/src/shadow.ts', ["import { z } from 'zod';", shadowed].join('\n'));
    expect(findings.filter((f) => f.title === REFINE_TITLE)).toHaveLength(1);
  });

  test('flags a refine when a local NaN shadows the global bare NaN fallback', () => {
    const shadowed = [
      "import { z } from 'zod';",
      "const NaN = 1;",
      "export const S = z.object({ amount: z.number().prefault(NaN).refine(() => false, { message: 'never' }) });",
    ].join('\n');
    const findings = check(SchemaContractRule, 'payments/src/shadow-bare.ts', shadowed);
    expect(findings.filter((f) => f.title === REFINE_TITLE)).toHaveLength(1);
  });

  test('flags a refine after a prefault whose fallback parses (z.number().prefault(1))', () => {
    const findings = check(SchemaContractRule, 'payments/src/x.ts',
      schema("z.number().prefault(1).refine((n) => n > 5, { message: 'big' })"));
    expect(findings.filter((f) => f.title === REFINE_TITLE)).toHaveLength(1);
  });

  // Review F1 (PR 177): a root union whose every member rejects absent input never runs its refine.
  test('does not flag a root union whose branches both reject omitted input', () => {
    const findings = check(SchemaContractRule, 'payments/src/x.ts',
      schema("z.union([z.string(), z.number()]).refine(() => true, { message: 'valid' })"));
    expect(findings.filter((f) => f.title === REFINE_TITLE)).toHaveLength(0);
  });

  test('does not flag a root union whose identifier members are strict (resolved through const aliases)', () => {
    const findings = check(SchemaContractRule, 'payments/src/x.ts', [
      "import { z } from 'zod';",
      'const n = z.number();',
      "export const S = z.object({ amount: z.union([z.string(), n]).refine(() => true, { message: 'valid' }) });",
    ].join('\n'));
    expect(findings.filter((f) => f.title === REFINE_TITLE)).toHaveLength(0);
  });

  test('flags a root union with a member that accepts undefined', () => {
    const findings = check(SchemaContractRule, 'payments/src/x.ts',
      schema("z.union([z.string(), z.undefined()]).refine(() => true, { message: 'valid' })"));
    expect(findings.filter((f) => f.title === REFINE_TITLE)).toHaveLength(1);
  });

  // Review F2 (PR 177): the refine receives a prefault fallback that fails an inner constraint, so the flag stays.
  test('flags a refine after a prefault whose fallback fails an inner string constraint (refine still runs)', () => {
    const findings = check(SchemaContractRule, 'payments/src/x.ts',
      schema("z.string().min(5).prefault('x').refine(() => true, { message: 'valid' })"));
    expect(findings.filter((f) => f.title === REFINE_TITLE)).toHaveLength(1);
  });

  // Review F3 (PR 177): void 0 and undefined classify identically.
  test('flags z.literal(void 0), which passes undefined to refine', () => {
    const findings = check(SchemaContractRule, 'payments/src/x.ts',
      schema("z.literal(void 0).refine(() => true, { message: 'valid' })"));
    expect(findings.filter((f) => f.title === REFINE_TITLE)).toHaveLength(1);
  });

  test('flags z.literal(undefined), which passes undefined to refine', () => {
    const findings = check(SchemaContractRule, 'payments/src/x.ts',
      schema("z.literal(undefined).refine(() => true, { message: 'valid' })"));
    expect(findings.filter((f) => f.title === REFINE_TITLE)).toHaveLength(1);
  });

  // Review F4 (PR 177): an identifier or-branch is resolved to its initializer.
  test('flags an optional schema variable used as an or branch', () => {
    const findings = check(SchemaContractRule, 'payments/src/x.ts', [
      "import { z } from 'zod';",
      'const maybe = z.string().optional();',
      "export const S = z.object({ amount: z.string().or(maybe).refine((v) => v !== undefined, { message: 'set' }) });",
    ].join('\n'));
    expect(findings.filter((f) => f.title === REFINE_TITLE)).toHaveLength(1);
  });

  test('does not flag a strict or-branch variable (resolved, rejects absent input)', () => {
    const findings = check(SchemaContractRule, 'payments/src/x.ts', [
      "import { z } from 'zod';",
      'const n = z.number();',
      "export const S = z.object({ amount: z.string().or(n).refine((v) => v !== '', { message: 'set' }) });",
    ].join('\n'));
    expect(findings.filter((f) => f.title === REFINE_TITLE)).toHaveLength(0);
  });

  // Unresolvable branches (imports, parameters) cannot be proven strict, so they stay flagged.
  test('flags an or-branch whose schema cannot be resolved (conservative)', () => {
    const findings = check(SchemaContractRule, 'payments/src/x.ts', [
      "import { z } from 'zod';",
      "import { imported } from './schemas';",
      "export const S = z.object({ amount: z.string().or(imported).refine((v) => v !== '', { message: 'set' }) });",
    ].join('\n'));
    expect(findings.filter((f) => f.title === REFINE_TITLE)).toHaveLength(1);
  });

  // Sourcery (PR 178): z.coerce.* accepts undefined (it coerces it), so a coerce member is never a strict rejecting branch.
  test('flags a root union with a z.coerce member, which coerces the omitted value and runs the refine', () => {
    for (const member of ['z.coerce.string()', 'z.coerce.boolean()']) {
      const findings = check(SchemaContractRule, 'payments/src/x.ts', [
        "import { z } from 'zod';",
        `export const S = z.object({ amount: z.union([${member}, z.number()]).refine(() => true, { message: 'set' }) });`,
      ].join('\n'));
      expect(findings.filter((f) => f.title === REFINE_TITLE), member).toHaveLength(1);
    }
  });

  // Sourcery (PR 178): only z.<base>() is a Zod constructor; a custom method named like one is not proven strict.
  test('flags a root union with a custom method call named like a strict base (maybe.string())', () => {
    const findings = check(SchemaContractRule, 'payments/src/x.ts', [
      "import { z } from 'zod';",
      "import { maybe } from './schemas';",
      "export const S = z.object({ amount: z.union([maybe.string(), z.number()]).refine(() => true, { message: 'set' }) });",
    ].join('\n'));
    expect(findings.filter((f) => f.title === REFINE_TITLE)).toHaveLength(1);
  });

  // Sourcery (PR 178): a const prefault schema used as an or() branch admits absent input when its fallback parses.
  test('flags an or-branch const whose prefault fallback parses (the branch substitutes it for undefined)', () => {
    const findings = check(SchemaContractRule, 'payments/src/x.ts', [
      "import { z } from 'zod';",
      "const p = z.string().prefault('x');",
      "export const S = z.object({ amount: z.string().or(p).refine((v) => v !== '', { message: 'set' }) });",
    ].join('\n'));
    expect(findings.filter((f) => f.title === REFINE_TITLE)).toHaveLength(1);
  });

  test('does not flag an or-branch const whose prefault fallback the base rejects (fails before the refine)', () => {
    const findings = check(SchemaContractRule, 'payments/src/x.ts', [
      "import { z } from 'zod';",
      'const p = z.number().prefault(Number.NaN);',
      "export const S = z.object({ amount: z.string().or(p).refine((v) => v !== '', { message: 'set' }) });",
    ].join('\n'));
    expect(findings.filter((f) => f.title === REFINE_TITLE)).toHaveLength(0);
  });

  // Sourcery (PR 178): a let binding can be reassigned, so its first initializer does not describe the schema.
  test('flags a root union whose member is a let binding (reassignment makes it unresolved)', () => {
    const findings = check(SchemaContractRule, 'payments/src/x.ts', [
      "import { z } from 'zod';",
      'let alias = z.number();',
      'alias = z.string().optional();',
      "export const S = z.object({ amount: z.union([alias, z.string()]).refine(() => true, { message: 'set' }) });",
    ].join('\n'));
    expect(findings.filter((f) => f.title === REFINE_TITLE)).toHaveLength(1);
  });

  // Sourcery (PR 178): any void expression is undefined, parenthesized or not.
  test('flags z.literal(void (0)), a parenthesized void operand', () => {
    const findings = check(SchemaContractRule, 'payments/src/x.ts',
      schema("z.literal(void (0)).refine(() => true, { message: 'valid' })"));
    expect(findings.filter((f) => f.title === REFINE_TITLE)).toHaveLength(1);
  });

  // Sourcery (PR 178): a z.literal argument that is a const bound to undefined is undefined; a const bound to a literal is not.
  test('flags a root union with z.literal(missing) where missing is a const bound to undefined', () => {
    const findings = check(SchemaContractRule, 'payments/src/x.ts', [
      "import { z } from 'zod';",
      'const missing = undefined;',
      "export const S = z.object({ amount: z.union([z.literal(missing), z.string()]).refine(() => true, { message: 'set' }) });",
    ].join('\n'));
    expect(findings.filter((f) => f.title === REFINE_TITLE)).toHaveLength(1);
  });

  test('does not flag a root union with z.literal(kind) where kind is a const bound to a literal string', () => {
    const findings = check(SchemaContractRule, 'payments/src/x.ts', [
      "import { z } from 'zod';",
      "const kind = 'a';",
      "export const S = z.object({ amount: z.union([z.literal(kind), z.number()]).refine(() => true, { message: 'set' }) });",
    ].join('\n'));
    expect(findings.filter((f) => f.title === REFINE_TITLE)).toHaveLength(0);
  });

  // Found while triaging the Sourcery review: a chained .or(z.undefined()) accepts absent input, so the refine runs.
  test('flags a refine after an or-branch that itself chains an or(undefined) (the nested branch accepts undefined)', () => {
    const findings = check(SchemaContractRule, 'payments/src/x.ts',
      schema("z.number().or(z.string().or(z.undefined())).refine((v) => v !== undefined, { message: 'set' })"));
    expect(findings.filter((f) => f.title === REFINE_TITLE)).toHaveLength(1);
  });

  // PR 178 cubic review: a BigInt literal is a defined value, so it never reaches the refine with undefined.
  test('does not flag z.literal(1n) and z.literal(-1n), which reject an omitted value before the refine', () => {
    for (const literal of ['z.literal(1n)', 'z.literal(-1n)']) {
      const findings = check(SchemaContractRule, 'payments/src/x.ts', [
        "import { z } from 'zod';",
        `export const S = z.object({ amount: z.union([${literal}, z.number()]).refine(() => true, { message: 'set' }) });`,
      ].join('\n'));
      expect(findings.filter((f) => f.title === REFINE_TITLE), literal).toHaveLength(0);
    }
  });

  // PR 178 cubic review: a prefault whose fallback fails the base parse rejects the omitted value before the refine.
  test('does not flag a root union whose member is a prefault that the base rejects (z.number().prefault(Number.NaN))', () => {
    const findings = check(SchemaContractRule, 'payments/src/x.ts', [
      "import { z } from 'zod';",
      "export const S = z.object({ amount: z.union([z.number().prefault(Number.NaN), z.number()]).refine(() => true, { message: 'set' }) });",
    ].join('\n'));
    expect(findings.filter((f) => f.title === REFINE_TITLE)).toHaveLength(0);
  });

  // PR 178 cubic review: z.null() and z.never() reject every omitted value, so a union of them is strict.
  test('does not flag a root union of z.null() and z.never(), which reject an omitted value before the refine', () => {
    const findings = check(SchemaContractRule, 'payments/src/x.ts', [
      "import { z } from 'zod';",
      "export const S = z.object({ amount: z.union([z.null(), z.never()]).refine(() => true, { message: 'set' }) });",
    ].join('\n'));
    expect(findings.filter((f) => f.title === REFINE_TITLE)).toHaveLength(0);
  });

  // PR 178 CodeRabbit review: the prefault fallback is parsed by the whole schema it wraps, including .or() branches, not only the root.
  test('flags a root union whose prefault wraps an .or() that accepts the fallback (z.number().or(z.string()).prefault("x"))', () => {
    const findings = check(SchemaContractRule, 'payments/src/x.ts', [
      "import { z } from 'zod';",
      "export const S = z.object({ amount: z.union([z.number().or(z.string()).prefault('x'), z.number()]).refine(() => true, { message: 'set' }) });",
    ].join('\n'));
    expect(findings.filter((f) => f.title === REFINE_TITLE)).toHaveLength(1);
  });

  // PR 178 CodeRabbit review: the fallback is classified from its AST, not its text. 'x'.length is a number, not a string.
  test('flags a root union whose prefault fallback is a number expression that starts with a quote (\'x\'.length)', () => {
    const findings = check(SchemaContractRule, 'payments/src/x.ts', [
      "import { z } from 'zod';",
      "export const S = z.object({ amount: z.union([z.number().prefault('x'.length), z.number()]).refine(() => true, { message: 'set' }) });",
    ].join('\n'));
    expect(findings.filter((f) => f.title === REFINE_TITLE)).toHaveLength(1);
  });

  // PR 178 CodeRabbit review: z.custom() and z.lazy() can accept an omitted value, so an .or() holding them is not strict.
  test('flags z.null().or(z.custom()), since z.custom() may accept the omitted value', () => {
    const findings = check(SchemaContractRule, 'payments/src/x.ts',
      schema("z.null().or(z.custom()).refine(() => true, { message: 'set' })"));
    expect(findings.filter((f) => f.title === REFINE_TITLE)).toHaveLength(1);
  });

  test('flags z.never().or(z.lazy(() => z.undefined())), since the lazy branch accepts the omitted value', () => {
    const findings = check(SchemaContractRule, 'payments/src/x.ts',
      schema("z.never().or(z.lazy(() => z.undefined())).refine(() => true, { message: 'set' })"));
    expect(findings.filter((f) => f.title === REFINE_TITLE)).toHaveLength(1);
  });

  // Control: the prefault is applied to z.number() before .or(), so 'x' is rejected by the base and the union stays strict.
  test('does not flag a root union whose prefault fallback the wrapped base rejects, with .or() applied after the prefault', () => {
    const findings = check(SchemaContractRule, 'payments/src/x.ts', [
      "import { z } from 'zod';",
      "export const S = z.object({ amount: z.union([z.number().prefault('x').or(z.string()), z.number()]).refine(() => true, { message: 'set' }) });",
    ].join('\n'));
    expect(findings.filter((f) => f.title === REFINE_TITLE)).toHaveLength(0);
  });
});
