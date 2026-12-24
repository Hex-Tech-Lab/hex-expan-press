/**
 * Error-handling and coercion rules from rules/quality.ts, CRITICAL classification: ErrorObservabilityRule and
 * ErrorNormalizationRule detect silent failures; TimeoutCleanupRule detects leaked timers; NumberCoercionGuardRule
 * detects Number(null) returning a silent 0. The other rules in quality.ts (naming, dead code, import order, async
 * keyword) are NON-CRITICAL and are not covered here.
 *
 * Each test asserts a concrete finding or a concrete non-finding on a realistic snippet.
 */

import { describe, test, expect } from 'vitest';
import { Project } from 'ts-morph';
import type { IRule } from '../engine';
import {
  ErrorObservabilityRule,
  ErrorNormalizationRule,
  TimeoutCleanupRule,
  NumberCoercionGuardRule,
} from '../rules/quality';

const project = new Project({ useInMemoryFileSystem: true });

function scan(rule: IRule, filePath: string, code: string) {
  return rule.check(project.createSourceFile(filePath, code, { overwrite: true }));
}

describe('ErrorObservabilityRule', () => {
  test('flags an empty catch block as a high-severity silent failure', () => {
    const findings = scan(ErrorObservabilityRule, 'web/lib/sync.ts', [
      'export async function sync(run: () => Promise<void>) {',
      '  try { await run(); } catch (err) {}',
      '}',
    ].join('\n'));
    const silent = findings.filter((f) => f.title === 'Observability: Empty catch block (silent failure)');
    expect(silent).toHaveLength(1);
    expect(silent[0]?.severity).toBe('high');
  });

  test('flags a catch that neither logs nor reports', () => {
    const findings = scan(ErrorObservabilityRule, 'web/lib/sync.ts', [
      'export async function sync(run: () => Promise<void>) {',
      '  try { await run(); } catch (err) { cleanup(); }',
      '}',
    ].join('\n'));
    const unlogged = findings.filter((f) => f.title === 'Observability: Catch block without error logging');
    expect(unlogged).toHaveLength(1);
    expect(unlogged[0]?.severity).toBe('medium');
  });

  // Triage item 4 negative controls: a rethrow and a stored reason are handled errors. A comment is not (R4).
  const unlogged = (code: string[]) =>
    scan(ErrorObservabilityRule, 'scripts/read.ts', code.join('\n'))
      .filter((f) => f.title === 'Observability: Catch block without error logging');

  test('does not flag a catch that rethrows the caught error', () => {
    expect(unlogged([
      'export function read(run: () => string) {',
      '  try { return run(); } catch (err) { throw err; }',
      '}',
    ])).toHaveLength(0);
  });

  test('does not flag a catch that rethrows a new error carrying the caught message', () => {
    expect(unlogged([
      'export function read(run: () => string, label: string) {',
      '  try { return run(); } catch (err) {',
      '    throw new Error(`cannot read ${label}: ${(err as Error).message}`);',
      '  }',
      '}',
    ])).toHaveLength(0);
  });

  test('does not flag a catch that stores the reason for a later throw', () => {
    expect(unlogged([
      'export function read(run: () => string) {',
      '  let lastErr = "";',
      '  for (let attempt = 0; attempt < 3; attempt++) {',
      '    try { return run(); } catch (e) { lastErr = e instanceof Error ? e.message : String(e); }',
      '  }',
      '  throw new Error(lastErr);',
      '}',
    ])).toHaveLength(0);
  });

  // R4: a comment documents a swallowed error; it does not handle it.
  test('still flags a catch whose only return sits inside a nested callback, which does not leave the catch function', () => {
    expect(unlogged([
      'export function read(run: () => string, schedule: (f: () => string) => void) {',
      '  try { return run(); } catch (err) {',
      '    schedule(() => { return err; });',
      '  }',
      '}',
    ])).toHaveLength(1);
  });

  test('still flags a retry-loop catch that only runs a cleanup call before the terminal throw', () => {
    expect(unlogged([
      'export function read(run: () => string, cleanup: () => void) {',
      '  for (let attempt = 0; attempt < 3; attempt++) {',
      '    try { return run(); } catch (e) { cleanup(); }',
      '  }',
      "  throw new Error('gave up');",
      '}',
    ])).toHaveLength(1);
  });

  test('does not flag a retry-loop catch that advances the backoff before the terminal throw', () => {
    expect(unlogged([
      'export function read(run: () => string) {',
      '  let delay = 100;',
      '  for (let attempt = 0; attempt < 3; attempt++) {',
      '    try { return run(); } catch (e) { delay *= 2; }',
      '  }',
      "  throw new Error('gave up');",
      '}',
    ])).toHaveLength(0);
  });

  test('still flags a swallowing return that a comment precedes', () => {
    expect(unlogged([
      'export function read(run: () => string) {',
      '  try { return run(); } catch {',
      '    // missing file is expected on first run; fall back to the default',
      '    return "";',
      '  }',
      '}',
    ])).toHaveLength(1);
  });

  test('still flags a swallowing return with a comment, when the caught error is bound but unused', () => {
    expect(unlogged([
      'export function read(run: () => string) {',
      '  try { return run(); } catch (err) {',
      '    /* fallback */ return null;',
      '  }',
      '}',
    ])).toHaveLength(1);
  });

  test('still flags a catch that throws an unrelated error and drops the cause', () => {
    expect(unlogged([
      'export function read(run: () => string) {',
      '  try { return run(); } catch (err) { throw new Error("failed"); }',
      '}',
    ])).toHaveLength(1);
  });

  test('still flags an uncommented swallowing return', () => {
    expect(unlogged([
      'export function read(run: () => string) {',
      '  try { return run(); } catch { return ""; }',
      '}',
    ])).toHaveLength(1);
  });

  test('does not flag a catch that logs through console', () => {
    const findings = scan(ErrorObservabilityRule, 'web/lib/sync.ts', [
      'export async function sync(run: () => Promise<void>) {',
      "  try { await run(); } catch (err) { console.error('[sync]', err); }",
      '}',
    ].join('\n'));
    expect(findings).toHaveLength(0);
  });

  test('does not flag a catch that reports to Sentry', () => {
    const findings = scan(ErrorObservabilityRule, 'web/lib/sync.ts', [
      'export async function sync(run: () => Promise<void>) {',
      '  try { await run(); } catch (err) { Sentry.captureException(err); }',
      '}',
    ].join('\n'));
    expect(findings).toHaveLength(0);
  });

  // SILENT DEFECT (red-green): hasObservability is a substring test over the raw catch text, so the words
  // "console." or "Sentry." inside a comment or a string literal count as logging. This catch swallows the error and
  // the rule reports nothing.
  test('flags a catch whose only mention of logging is inside a comment', () => {
    const findings = scan(ErrorObservabilityRule, 'web/lib/sync.ts', [
      'export async function sync(run: () => Promise<void>) {',
      '  try { await run(); } catch (err) {',
      '    // console.error is wired up in the logger module later',
      '  }',
      '}',
    ].join('\n'));
    const unlogged = findings.filter((f) => f.title === 'Observability: Catch block without error logging');
    expect(unlogged).toHaveLength(1);
  });

  test('counts only the shared fault reporters, not a call whose name merely ends with one or a report that can stay silent', () => {
    const body = (call: string) => [
      'export async function sync(run: () => Promise<void>) {',
      `  try { await run(); } catch { ${call}(new Error("sync failed"), { area: "x" }); }`,
      '}',
    ];
    expect(unlogged(body('reportPaymentFault'))).toHaveLength(0);
    expect(unlogged(body('reportAuthFault'))).toHaveLength(0);
    expect(unlogged(body('reportUnlessVisitorRejection'))).toHaveLength(1);
    expect(unlogged(body('faults.reportAuthFault'))).toHaveLength(1);
    expect(unlogged(body('notReportPaymentFault'))).toHaveLength(1);
    expect(unlogged(body('service.reportPaymentFault'))).toHaveLength(1);
  });

  test('flags a catch whose only mention of Sentry is a status-label string', () => {
    const findings = scan(ErrorObservabilityRule, 'web/lib/sync.ts', [
      'export async function sync(run: () => Promise<void>) {',
      '  try { await run(); } catch (err) { setStatus("Sentry. unavailable"); }',
      '}',
    ].join('\n'));
    const unlogged = findings.filter((f) => f.title === 'Observability: Catch block without error logging');
    expect(unlogged).toHaveLength(1);
  });

  test('skips test files, best-effort rmdirSync cleanup, comment-only unbound fallback catches, error-object returns, and fail-closed URL checks', () => {
    expect(scan(ErrorObservabilityRule, 'scripts/__tests__/helper.test.ts', 'try { run(); } catch { return true; }')).toHaveLength(0);
    expect(scan(ErrorObservabilityRule, 'scripts/clean.ts', 'try { fs.rmdirSync(dir); } catch {}')).toHaveLength(0);
    expect(scan(ErrorObservabilityRule, 'scripts/state.ts', 'try { s = JSON.parse(raw); } catch { // fresh state\n}')).toHaveLength(0);
    expect(scan(ErrorObservabilityRule, 'scripts/http.ts', 'async function f() { try { return await g(); } catch (err) { return { error: (err as Error).message }; } }')).toHaveLength(0);
    expect(scan(ErrorObservabilityRule, 'scripts/url.ts', 'function ok(u: string) { try { return new URL(u).hostname === "x"; } catch { return false; } }')).toHaveLength(0);
  });
});

describe('ErrorNormalizationRule', () => {
  test('flags a raw caught value forwarded to Sentry without normalization', () => {
    const findings = scan(ErrorNormalizationRule, 'web/lib/sync.ts', [
      'export async function sync(run: () => Promise<void>) {',
      '  try { await run(); } catch (err) { Sentry.captureException(err); }',
      '}',
    ].join('\n'));
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({ severity: 'medium', title: "Code Quality: Catch variable 'err' forwarded without normalization" });
  });

  test('flags a raw caught value that is rethrown without normalization', () => {
    const findings = scan(ErrorNormalizationRule, 'web/lib/sync.ts', [
      'export async function sync(run: () => Promise<void>) {',
      '  try { await run(); } catch (err) { throw err; }',
      '}',
    ].join('\n'));
    expect(findings).toHaveLength(1);
  });

  test('does not flag a caught value narrowed with instanceof Error before it is forwarded', () => {
    const findings = scan(ErrorNormalizationRule, 'web/lib/sync.ts', [
      'export async function sync(run: () => Promise<void>) {',
      '  try { await run(); } catch (err) {',
      '    Sentry.captureException(err instanceof Error ? err : new Error(String(err)));',
      '  }',
      '}',
    ].join('\n'));
    expect(findings).toHaveLength(0);
  });

  test('does not flag a catch that forwards only the message property', () => {
    const findings = scan(ErrorNormalizationRule, 'web/lib/sync.ts', [
      'export async function sync(run: () => Promise<void>) {',
      "  try { await run(); } catch (err) { console.error('sync failed', err.message); }",
      '}',
    ].join('\n'));
    expect(findings).toHaveLength(0);
  });

  test('does not run on a catch with no binding', () => {
    const findings = scan(ErrorNormalizationRule, 'web/lib/sync.ts', [
      'export async function sync(run: () => Promise<void>) {',
      "  try { await run(); } catch { Sentry.captureException(new Error('sync')); }",
      '}',
    ].join('\n'));
    expect(findings).toHaveLength(0);
  });
});

describe('TimeoutCleanupRule', () => {
  test('flags a timer handle that is never cleared', () => {
    const findings = scan(TimeoutCleanupRule, 'web/lib/poll.ts', [
      'export function startPolling(poll: () => void) {',
      '  const retryTimer = setTimeout(poll, 1000);',
      '  return retryTimer;',
      '}',
    ].join('\n'));
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({ severity: 'medium', title: "Resource Leak: Timer handle 'retryTimer' not cleared" });
  });

  test('does not flag an interval that is cleared with clearInterval', () => {
    const findings = scan(TimeoutCleanupRule, 'web/lib/poll.ts', [
      'export function startPolling(poll: () => void) {',
      '  const tick = setInterval(poll, 500);',
      '  return () => clearInterval(tick);',
      '}',
    ].join('\n'));
    expect(findings).toHaveLength(0);
  });

  test('skips the scanner\'s own test files, which embed bad code as template text', () => {
    const findings = scan(TimeoutCleanupRule, 'scripts/qa-intel/engine/rules.test.ts', [
      "const code = 'const timerId = setTimeout(run, 10)';",
    ].join('\n'));
    expect(findings).toHaveLength(0);
  });
});

describe('NumberCoercionGuardRule', () => {
  test('flags Number applied to an unguarded query parameter', () => {
    const findings = scan(NumberCoercionGuardRule, 'web/app/api/list/route.ts', [
      'export function limitFrom(query: { limit?: string | null }) {',
      '  const limit = Number(query.limit);',
      '  return limit;',
      '}',
    ].join('\n'));
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({ severity: 'medium', title: "Code Quality: Unguarded 'Number(query.limit)' coercion" });
  });

  test('does not flag Number applied to a numeric literal', () => {
    const findings = scan(NumberCoercionGuardRule, 'web/app/api/list/route.ts', 'const fallback = Number(42);');
    expect(findings).toHaveLength(0);
  });

  test('does not flag Number guarded by a typeof check in the same statement', () => {
    const findings = scan(NumberCoercionGuardRule, 'web/app/api/list/route.ts', [
      'export function limitFrom(raw: unknown) {',
      "  const limit = typeof raw === 'number' || typeof raw === 'string' ? Number(raw) : 20;",
      '  return limit;',
      '}',
    ].join('\n'));
    expect(findings).toHaveLength(0);
  });

  test('does not flag a Number call with more than one argument', () => {
    const findings = scan(NumberCoercionGuardRule, 'web/app/api/list/route.ts', 'const pair = Number(a, b);');
    expect(findings).toHaveLength(0);
  });

  test('skips test files and explicit || fallback / ?? literal patterns', () => {
    expect(scan(NumberCoercionGuardRule, 'payments/test/fake.test.ts', 'const n = Number(store.get(k));')).toHaveLength(0);
    expect(scan(NumberCoercionGuardRule, 'scripts/cli.ts', [
      'const chunk = Number(raw) || 300;',
      'const limit = Number(getArg("limit") ?? Infinity);',
    ].join('\n'))).toHaveLength(0);
  });

  // Number(null) and Number("") are 0: finite, an integer, and not NaN. A check AFTER the conversion cannot catch them.
  test('still flags a Number result that is only checked for finiteness or NaN after the conversion', () => {
    expect(scan(NumberCoercionGuardRule, 'scripts/cli.ts', [
      'const isPath = isNaN(Number(arg));',
      'function check(x: unknown) { const f = Number(x); if (!Number.isFinite(f)) throw new Error("bad"); return f; }',
    ].join('\n'))).toHaveLength(2);
  });
});
