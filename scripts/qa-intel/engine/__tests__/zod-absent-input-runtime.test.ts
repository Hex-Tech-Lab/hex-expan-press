// Runtime facts about zod 4 that SchemaContractRule relies on. Each test runs the real zod against an omitted field,
// so a zod upgrade that changes one of these behaviors fails here before the classifier silently drifts.
// Verified against zod 4.6.6 (the locked version).
import { describe, test, expect } from 'vitest';
import { z } from 'zod';

describe('zod 4 absent-input behavior that SchemaContractRule depends on', () => {
  test('or(z.literal(undefined)) lets an omitted field reach the refine, which can reject it', () => {
    let received: unknown = 'not-called';
    const result = z.object({
      x: z.string().or(z.literal(undefined)).refine((v) => { received = v; return v !== undefined; }),
    }).safeParse({});
    expect(received).toBeUndefined();
    expect(result.success).toBe(false);
  });

  test('prefault with a fallback the base rejects fails before the refine runs', () => {
    let called = false;
    const result = z.object({
      x: z.number().prefault(Number.NaN).refine(() => { called = true; return true; }),
    }).safeParse({});
    expect(result.success).toBe(false);
    expect(called).toBe(false);
  });

  test('prefault with a valid fallback reaches the refine with that fallback', () => {
    let received: unknown = 'not-called';
    z.object({
      x: z.number().prefault(1).refine((v) => { received = v; return true; }),
    }).safeParse({});
    expect(received).toBe(1);
  });

  test('default before the refine: the refine receives the default and its rejection fails the request', () => {
    const result = z.object({ x: z.number().default(1).refine((v) => v > 5) }).safeParse({});
    expect(result.success).toBe(false);
  });

  test('optional before the refine: the refine runs with undefined; a boolean false does not reject, a throw does', () => {
    let called = false;
    const result = z.object({
      x: z.string().optional().refine((v) => { called = true; return v === 'ok'; }),
    }).safeParse({});
    expect(called).toBe(true);
    expect(result.success).toBe(true);
    expect(() => z.object({ x: z.string().optional().refine((v) => (v as string).length > 0) }).safeParse({})).toThrow(TypeError);
  });

  test('refine before .optional() short-circuits: the refine never runs for an omitted field', () => {
    let called = false;
    const result = z.object({
      x: z.string().refine((v) => { called = true; return v.length > 0; }).optional(),
    }).safeParse({});
    expect(called).toBe(false);
    expect(result.success).toBe(true);
  });

  test('nullable does not admit undefined: the omitted field is rejected before the refine', () => {
    let called = false;
    const result = z.object({
      x: z.number().nullable().refine(() => { called = true; return true; }),
    }).safeParse({});
    expect(result.success).toBe(false);
    expect(called).toBe(false);
  });

  // Review F1 (PR 177): a root union of strict branches never reaches its refine for an omitted field.
  test('a root union of strict branches rejects an omitted field before refine', () => {
    let called = false;
    const result = z.object({
      x: z.union([z.string(), z.number()]).refine(() => { called = true; return true; }),
    }).safeParse({});
    expect(result.success).toBe(false);
    expect(called).toBe(false);
  });

  // Review F2 (PR 177): a constraint that rejects the prefault fallback does NOT stop the refine. The refine receives the
  // fallback, so the classifier's flag for this shape is correct. Only a base TYPE failure stops the refine (next test).
  test('a prefault fallback that fails an inner constraint still reaches refine with the fallback', () => {
    let received: unknown = 'not-called';
    const result = z.object({
      x: z.string().min(5).prefault('x').refine((v) => { received = v; return true; }),
    }).safeParse({});
    expect(received).toBe('x');
    expect(result.success).toBe(false);
  });

  test('a prefault fallback of the wrong base type stops before refine', () => {
    let called = false;
    const result = z.object({
      // The cast is deliberate: a wrong-type fallback is the behavior under test, not a typing mistake.
      x: z.string().prefault(5 as unknown as string).refine(() => { called = true; return true; }),
    }).safeParse({});
    expect(result.success).toBe(false);
    expect(called).toBe(false);
  });

  // Review F3 (PR 177): void 0 and undefined are the same value, and the refine receives undefined for both.
  // The omitted key is rejected by the object layer (nonoptional), so success is false; the refine still runs.
  test('z.literal(void 0) passes undefined to refine, the same as z.literal(undefined)', () => {
    let received: unknown = 'not-called';
    const result = z.object({
      x: z.literal(void 0).refine((v) => { received = v; return true; }),
    }).safeParse({});
    expect(received).toBeUndefined();
    expect(result.success).toBe(false);
  });

  // Review F4 (PR 177): an identifier .or() branch that is optional admits the omitted value, so refine receives undefined.
  test('an optional schema variable used as an or branch passes undefined to refine', () => {
    let received: unknown = 'not-called';
    const maybe = z.string().optional();
    const result = z.object({
      x: z.string().or(maybe).refine((v) => { received = v; return true; }),
    }).safeParse({});
    expect(received).toBeUndefined();
    expect(result.success).toBe(true);
  });

  // Sourcery (PR 178): z.coerce.* coerces the omitted value instead of rejecting it, so the root union's refine runs.
  test('a z.coerce.string() union member accepts an omitted field, so the refine runs', () => {
    let called = false;
    z.object({
      x: z.union([z.coerce.string(), z.number()]).refine(() => { called = true; return true; }),
    }).safeParse({});
    expect(called).toBe(true);
  });

  // Found while triaging PR 178: a chained or(undefined) makes the nested branch admit the omitted value.
  test('a nested z.string().or(z.undefined()) branch admits the omitted field, so the refine runs', () => {
    let received: unknown = 'not-called';
    z.object({
      x: z.number().or(z.string().or(z.undefined())).refine((v) => { received = v; return true; }),
    }).safeParse({});
    expect(received).toBeUndefined();
  });

  // Sourcery (PR 178): a const prefault branch substitutes its parsing fallback for the omitted value.
  test('a prefault or-branch substitutes its fallback for the omitted field, so the refine receives the fallback', () => {
    let received: unknown = 'not-called';
    const p = z.string().prefault('x');
    z.object({
      x: z.string().or(p).refine((v) => { received = v; return true; }),
    }).safeParse({});
    expect(received).toBe('x');
  });

  // PR 178 cubic review: these schemas reject an omitted value before any refine runs, so the classifier treats them as strict.
  test('z.null(), z.never() and a BigInt literal reject an omitted field before the refine runs', () => {
    const schemas: z.ZodType[] = [z.null(), z.never(), z.literal(1n)];
    for (const schema of schemas) {
      let called = false;
      const result = z.object({
        x: schema.refine(() => { called = true; return true; }),
      }).safeParse({});
      expect(result.success).toBe(false);
      expect(called).toBe(false);
    }
  });

  test('a prefault whose fallback the base rejects fails before the refine runs (inside a union)', () => {
    let called = false;
    const result = z.object({
      x: z.union([z.number().prefault(Number.NaN), z.number()]).refine(() => { called = true; return true; }),
    }).safeParse({});
    expect(result.success).toBe(false);
    expect(called).toBe(false);
  });

  // PR 178 CodeRabbit review: the fallback is parsed by the whole schema the prefault wraps, so an .or() branch that accepts it lets the refine run.
  test('a prefault fallback accepted by the .or() before it reaches the refine (z.number().or(z.string()).prefault("x"))', () => {
    let received: unknown = 'not-called';
    z.object({
      x: z.union([z.number().or(z.string()).prefault('x'), z.number()]).refine((v) => { received = v; return true; }),
    }).safeParse({});
    expect(received).toBe('x');
  });

  // A fallback that is a number expression (not a literal) is parsed as the number it evaluates to.
  test("a prefault fallback written as 'x'.length is the number 1 and reaches the refine", () => {
    let received: unknown = 'not-called';
    z.object({
      x: z.union([z.number().prefault('x'.length), z.number()]).refine((v) => { received = v; return true; }),
    }).safeParse({});
    expect(received).toBe(1);
  });

  // z.custom() and z.lazy() can accept an omitted value, so the refine runs with undefined.
  test('z.null().or(z.custom()) and z.never().or(z.lazy(() => z.undefined())) reach the refine with an omitted value', () => {
    const seen: unknown[] = [];
    z.object({
      a: z.null().or(z.custom()).refine((v) => { seen.push(v); return true; }),
      b: z.never().or(z.lazy(() => z.undefined())).refine((v) => { seen.push(v); return true; }),
    }).safeParse({});
    expect(seen).toEqual([undefined, undefined]);
  });
});
