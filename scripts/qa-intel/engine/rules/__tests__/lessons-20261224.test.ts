import { Project } from "ts-morph";
import { describe, expect, it } from "vitest";
import type { Rule } from "../../domain/Rule";
import * as registered from "../index";
import * as lessons from "../lessons-20261224";

function run(rule: Rule, code: string, filePath = "payments/src/example.ts") {
  const ast = new Project({ useInMemoryFileSystem: true }).createSourceFile(filePath, code);
  return rule.check({ filePath, ast });
}

describe("lessons-20261224: production registration", () => {
  it("registers every rule, each with its own name", () => {
    const rules = Object.values(lessons) as Rule[];
    expect(rules).toHaveLength(4);
    expect(new Set(rules.map((rule) => rule.name)).size).toBe(4);
    for (const rule of rules) expect(Object.values(registered)).toContain(rule);
  });
});

describe("AmountOrderedWithoutCurrencyRule (PR #220)", () => {
  const rule = lessons.AmountOrderedWithoutCurrencyRule;
  it.each([
    ["an order", "const least = (a: P, b: P) => (a.amount < b.amount ? a : b);"],
    ["a difference", "const order = (a: P, b: P) => a.amount - b.amount;"],
    ["an order with the currency only as a tie-break", "function order(a: P, b: P) { if (a.amount !== b.amount) return a.amount - b.amount; return a.currency === b.currency ? 0 : 1; }"],
    ["an order of converted amounts", "const order = (a: P, b: P) => Number(a.amount) - Number(b.amount);"],
    ["an order after a currency check of other records", "function f(a: P, b: P, c: P, d: P) { if (c.currency !== d.currency) return 0; return a.amount - b.amount; }"],
    ["an order after a currency check on another path", "function f(a: P, b: P, x: boolean) { if (x) { if (a.currency !== b.currency) return 0; } return a.amount - b.amount; }"],
  ])("flags %s", (_name, code) => {
    expect(run(rule, code)).toHaveLength(1);
  });
  it.each([
    ["the currency is checked", "const least = (a: P, b: P) => (a.currency !== b.currency ? null : a.amount < b.amount ? a : b);"],
    ["the field names its currency", "const order = (a: P, b: P) => a.amount_usd - b.amount_usd;"],
    ["it is a count", "const order = (a: P, b: P) => a.count - b.count;"],
    ["one side is a number", "const paid = (a: P) => a.amount > 0;"],
    ["both sides are the same record", "const ok = (a: P) => a.amount === a.amount;"],
  ])("does not flag when %s", (_name, code) => {
    expect(run(rule, code)).toHaveLength(0);
  });
});

describe("WriteFailureHiddenBeforeRethrowRule (PR #219)", () => {
  const rule = lessons.WriteFailureHiddenBeforeRethrowRule;
  const sample = (inner: string, last = "throw err;") =>
    `async function run() { try { await deliver(); } catch (err) { try { await saveContact(); } catch (e) { ${inner} } ${last} } }`;
  it("flags a failed write that is only logged before the rethrow", () => {
    expect(run(rule, sample("console.error(e);"))).toHaveLength(1);
  });
  it("flags the shape PR #219 had: a logged .catch() inside a condition", () => {
    expect(run(rule, "async function run() { try { await deliver(); } catch (err) { if (blocked(err)) { await saveContact().catch((e: unknown) => { console.error(e); }); } throw err; } }")).toHaveLength(1);
    expect(run(rule, "async function run() { try { await deliver(); } catch (err) { await saveContact().catch(() => undefined); throw err; } }")).toHaveLength(1);
  });
  it.each(["updateContact()", "markSaleRefunded(sb)"])("counts %s as a write", (write) => {
    expect(run(rule, `async function run() { try { await deliver(); } catch (err) { await ${write}.catch(log); throw err; } }`)).toHaveLength(1);
  });
  const handled = (handler: string, before = "") =>
    `${before} async function run() { try { await deliver(); } catch (err) { await saveContact().catch(${handler}); throw err; } }`;
  it.each([["(e) => { return undefined; }"], ["log"], ["report.fault"]])("flags the handler %s, which settles the promise", (handler) => {
    expect(run(rule, handled(handler))).toHaveLength(1);
  });
  it.each(["", "undefined", "null"])("does not flag .catch(%s), which handles nothing", (handler) => {
    expect(run(rule, handled(handler))).toHaveLength(0);
  });
  it("reads a handler named in the same file", () => {
    expect(run(rule, handled("log", "function log(e: unknown) { console.error(e); }"))).toHaveLength(1);
    expect(run(rule, handled("retry", "function retry(e: unknown): never { throw new RetryableError(e); }"))).toHaveLength(0);
    expect(run(rule, handled("retry", "const retry = (e: unknown) => Promise.reject(new RetryableError(e));"))).toHaveLength(0);
  });
  it("is not fooled by a return inside a callback", () => {
    expect(run(rule, sample("report(() => { return e; });"))).toHaveLength(1);
  });
  it.each([
    ["the write's failure is thrown", sample("throw new RetryableError(e);")],
    ["the outer catch does not rethrow", sample("console.error(e);", "")],
    ["the write is not caught", "async function run() { try { await deliver(); } catch (err) { await saveContact(); throw err; } }"],
    ["the save's own handler passes the failure on", "async function run() { try { await deliver(); } catch (err) { await saveContact().catch((e) => { throw new RetryableError(e); }); throw err; } }"],
    ["the inner step is not a write", "async function run() { try { await deliver(); } catch (err) { try { await release(); } catch (e) { log(e); } throw err; } }"],
  ])("does not flag when %s", (_name, code) => {
    expect(run(rule, code)).toHaveLength(0);
  });
});

describe("WallClockCacheAgeRule (PR #218)", () => {
  const rule = lessons.WallClockCacheAgeRule;
  const sample = (clock: string, holder = "const kept = new Map<string, { at: number }>();") =>
    `${holder}\nexport function get(key: string, now: number = ${clock}) { const old = kept.get(key); return old && now - old.at < 1000; }`;
  it("flags the system clock as the age of a remembered entry", () => {
    expect(run(rule, sample("Date.now()"))).toHaveLength(1);
  });
  it("does not flag the steady clock, or a file that remembers nothing", () => {
    expect(run(rule, sample("performance.now()"))).toHaveLength(0);
    expect(run(rule, sample("Date.now()", "declare const kept: Store;"))).toHaveLength(0);
  });
  it("flags only the clock the age is read from", () => {
    expect(run(rule, `${sample("Date.now()")}\nexport const stamp = () => ({ savedAt: Date.now() });`)).toHaveLength(1);
    expect(run(rule, `${sample("performance.now()")}\nexport const stamp = () => ({ savedAt: Date.now() });`)).toHaveLength(0);
  });
  const kept = "const kept = new Map<string, { at: number; expiresAt: number }>();\n";
  it.each([
    ["an age read directly", "export const age = (k: string) => Date.now() - kept.get(k)!.at;"],
    ["an expiry", "export function live(k: string) { const e = kept.get(k); return e && e.expiresAt > Date.now(); }"],
    ["an entry of a loop", "export function sweep() { for (const [k, e] of kept) { if (Date.now() - e.at > 9) kept.delete(k); } }"],
  ])("flags %s", (_name, code) => {
    expect(run(rule, kept + code)).toHaveLength(1);
  });
  it.each([
    ["a database row", "export const age = (row: { createdAt: number }) => Date.now() - row.createdAt;"],
    ["a row of another list in a loop", "export function old(rows: R[]) { for (const row of rows) { if (Date.now() - row.createdAt > 9) log(row); } }"],
  ])("does not flag %s in a file that also keeps a Map", (_name, code) => {
    expect(run(rule, kept + code)).toHaveLength(0);
  });
  it("does not flag a time that is only stored", () => {
    expect(run(rule, "const kept = new Map();\nexport const add = (k: string) => kept.set(k, { at: Date.now() });")).toHaveLength(0);
  });
});

describe("UnreadablePrivacySwitchStaysOnRule (PR #219)", () => {
  const rule = lessons.UnreadablePrivacySwitchStaysOnRule;
  const sample = (setting: string, branch: string) => `let on = d.x; if (typeof p.x === "boolean") on = p.x; else ${branch.replace("NAME", setting)}`;
  it("flags a personal-data switch that keeps its default", () => {
    expect(run(rule, sample("sale_contacts_capture_enabled", 'fallbacks.push("NAME");'))).toHaveLength(1);
    expect(run(rule, sample("email_tracking_enabled", '{ on = true; fallbacks.push("NAME"); }'))).toHaveLength(1);
  });
  it.each([
    ["another variable is set to false", '{ other = false; fallbacks.push("NAME"); }'],
    ["it is only turned off in a callback", '{ later(() => { on = false; }); fallbacks.push("NAME"); }'],
    ["it is only turned off sometimes", '{ if (strict) on = false; fallbacks.push("NAME"); }'],
  ])("flags it when %s", (_name, branch) => {
    expect(run(rule, sample("sale_contacts_capture_enabled", branch))).toHaveLength(1);
  });
  it("does not flag one that is turned off, or a switch about something else", () => {
    expect(run(rule, sample("sale_contacts_capture_enabled", '{ on = false; fallbacks.push("NAME"); }'))).toHaveLength(0);
    expect(run(rule, sample("buyer_country_gate_enabled", 'fallbacks.push("NAME");'))).toHaveLength(0);
  });
});

describe("test files", () => {
  it("are left alone by every rule", () => {
    const code = 'fallbacks.push("email_tracking_enabled"); const f = (a: P, b: P) => a.amount - b.amount;';
    for (const rule of Object.values(lessons) as Rule[]) expect(run(rule, code, "web/app/__tests__/x.test.ts")).toHaveLength(0);
  });
});
