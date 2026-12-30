import { Project } from "ts-morph";
import { describe, expect, it } from "vitest";
import type { Rule } from "../../domain/Rule";
import * as registered from "../index";
import * as lessons from "../lessons-20261230";

const TEST_FILE = "web/app/api/__tests__/example.test.ts";
const CODE_FILE = "src/adapters/payments/example.ts";
function run(rule: Rule, code: string, filePath: string) {
  const ast = new Project({ useInMemoryFileSystem: true }).createSourceFile(filePath, code);
  return rule.check({ filePath, ast });
}

describe("lessons-20261230: production registration", () => {
  it("registers every rule, each with its own name", () => {
    const rules = Object.values(lessons) as Rule[];
    expect(rules).toHaveLength(2);
    expect(new Set(rules.map((rule) => rule.name)).size).toBe(2);
    for (const rule of rules) expect(Object.values(registered)).toContain(rule);
  });
});

describe("EveryOnPossiblyEmptyListRule (PR #306)", () => {
  const rule = lessons.EveryOnPossiblyEmptyListRule;
  const inTest = (body: string, before = "") => `${before} it("x", () => { ${body} });`;
  const EVERY = "expect(h.report.mock.calls.every(([, c]) => c.level === 'warning')).toBe(true);";

  it("flags the shape PR #306 had: the proof is about another spy", () => {
    expect(run(rule, inTest(`expect(h.create).toHaveBeenCalledTimes(3); ${EVERY}`), TEST_FILE)).toHaveLength(1);
  });
  it.each([
    ["toBeTruthy", "expect(rows.every(ok)).toBeTruthy();"],
    ["not false", "expect(rows.every(ok)).not.toBe(false);"],
    ["a mapped list", "expect(Object.values(off).map(f).every(ok)).toBe(true);"],
    ["a proof that something is not in it", 'expect(rows).not.toContain("a"); expect(rows.every(ok)).toBe(true);'],
    ["a proof that it may be empty", "expect(rows).toHaveLength(0); expect(rows.every(ok)).toBe(true);"],
    ["a proof that a spy was not called", `expect(h.report).not.toHaveBeenCalled(); ${EVERY}`],
    ["a length that may be zero", "expect(rows.length).toBeGreaterThanOrEqual(0); expect(rows.every(ok)).toBe(true);"],
    ["a zero written another way", "expect(rows).toHaveLength(0.0); expect(rows.length).toBe(0.0); expect(rows.every(ok)).toBe(true);"],
    ["a comparison with a list that may be empty", "expect(rows).toEqual([...items]); expect(rows.every(ok)).toBe(true);"],
    ["a comparison with a list that holds only a comment", "expect(rows).toEqual([/* none */]); expect(rows.every(ok)).toBe(true);"],
    ["not falsy", "expect(rows.every(ok)).not.toBeFalsy();"],
    ["a proof that only runs sometimes", "if (cond) expect(rows).toHaveLength(1); expect(rows.every(ok)).toBe(true);"],
    ["a list that is set again", 'let rows = ["a"]; rows = []; expect(rows.every(ok)).toBe(true);'],
    ["an empty literal", "expect([].every(ok)).toBe(true);"],
    ["a proof in another test", 'expect(rows.every(ok)).toBe(true); }); it("y", () => { expect(rows).toHaveLength(2);'],
  ])("flags %s", (_name, body) => {
    expect(run(rule, inTest(body), TEST_FILE)).toHaveLength(1);
  });
  it.each([
    ["the length is said", "expect(rows).toHaveLength(3); expect(rows.every(ok)).toBe(true);"],
    ["the length is said after it", "expect(rows.every(ok)).toBe(true); expect(rows.length).toBeGreaterThan(0);"],
    ["the length is a value", "expect(rows.length).toBe(n); expect(rows.every(ok)).toBe(true);"],
    ["the spy was called", `expect(h.report).toHaveBeenCalledTimes(2); ${EVERY}`],
    ["the calls are counted", `expect(h.report.mock.calls).toHaveLength(2); ${EVERY}`],
    ["one entry is proven", "expect(rows.some(ok)).toBe(true); expect(rows.every(ok)).toBe(true);"],
    ["its values are compared", 'expect(rows).toEqual(["a"]); expect(rows.every(ok)).toBe(true);'],
    ["both stand in the same branch", "if (cond) { expect(rows).toHaveLength(1); expect(rows.every(ok)).toBe(true); }"],
    ["it is compared with a constant list", 'const WANT = ["a"]; expect(rows).toEqual(WANT); expect(rows.every(ok)).toBe(true);'],
    ["it contains something", 'expect(rows.map((r) => r.id)).toContain("a"); expect(rows.every(ok)).toBe(true);'],
    ["the list is written out", 'expect(["a", "b"].every(ok)).toBe(true);'],
    ["it must be false", "expect(rows.every(ok)).toBe(false);"],
    ["every() is not what is asserted", "expect(rows.filter((r) => r.every(ok))).toEqual([]);"],
  ])("does not flag when %s", (_name, body) => {
    expect(run(rule, inTest(body), TEST_FILE)).toHaveLength(0);
  });
  it("reads a list written out as a constant", () => {
    expect(run(rule, inTest("expect(NAMES.every(ok)).toBe(true);", 'const NAMES = ["a"];'), TEST_FILE)).toHaveLength(0);
    expect(run(rule, inTest("expect(NAMES.every(ok)).toBe(true);", "const NAMES: string[] = [];"), TEST_FILE)).toHaveLength(1);
  });
  it("leaves code that is not a test alone", () => {
    expect(run(rule, inTest(EVERY), CODE_FILE)).toHaveLength(0);
  });
});

describe("SettingKeyCanOverwriteRule (PR #306)", () => {
  const rule = lessons.SettingKeyCanOverwriteRule;
  const CONSENT = "[GLOBAL.delivery.buyer_consent_metadata_key]";

  it("flags the shape PR #306 had, once", () => {
    const code = `const metadata = { ...(c !== undefined ? { ${CONSENT}: String(c) } : {}), ...(s ? { [REFERENCE_KEY]: s } : {}), product_id: id };`;
    expect(run(rule, code, CODE_FILE)).toHaveLength(1);
  });
  it.each([
    ["Paddle's shape: the second name is set later", "function f() { const data = { [o.buyer_consent_key]: c }; if (r) data[o.order_ref_key] = r; return data; }"],
    ["a plain key set later", `function f() { const data = { ${CONSENT}: c }; data.product_id = id; return data; }`],
    ["a spread of unknown keys", `const data = { ...rest, ${CONSENT}: c };`],
    ["a spread behind &&", `const data = { ...(on && { ${CONSENT}: c }), product_id: id };`],
    ["a spread behind ||", `const data = { ...(existing || { ${CONSENT}: c }) };`],
    ["a spread behind ??", `const data = { ...(existing ?? { ${CONSENT}: c }) };`],
    ["a variable that gets the object later", "function f() { let data: Record<string, string>; data = { [o.buyer_consent_key]: c }; if (r) data[o.order_ref_key] = r; return data; }"],
    ["a quoted key", `const data = { ${CONSENT}: c, "product_id": id };`],
  ])("flags %s", (_name, code) => {
    expect(run(rule, code, CODE_FILE)).toHaveLength(1);
  });
  it.each([
    ["it is the only key", `const data = { ${CONSENT}: c };`],
    ["the same key is in both branches", `const data = { ...(c ? { ${CONSENT}: "true" } : { ${CONSENT}: "false" }) };`],
    ["the key is not from a setting", "const data = { [item.id]: a, other: b };"],
    ["the key is a constant", "const data = { [REFERENCE_KEY]: a, other: b };"],
    ["the other key sits in an object below", `const data = { ${CONSENT}: { product_id: id } };`],
    ["another variable of the same name is changed", `function f() { if (a) { const data = { ${CONSENT}: c }; return data; } const data: R = {}; data.product_id = id; return data; }`],
    ["another variable is changed later", `function f() { const data = { ${CONSENT}: c }; other.product_id = id; return data; }`],
  ])("does not flag when %s", (_name, code) => {
    expect(run(rule, code, CODE_FILE)).toHaveLength(0);
  });
  it("leaves test files alone", () => {
    expect(run(rule, `const data = { ${CONSENT}: c, product_id: id };`, TEST_FILE)).toHaveLength(0);
  });
});
