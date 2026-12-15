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
});
