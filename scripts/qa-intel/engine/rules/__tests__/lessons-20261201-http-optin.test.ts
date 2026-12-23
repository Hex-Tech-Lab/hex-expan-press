import { describe, expect, test } from "vitest";
import { Project } from "ts-morph";
import { HttpSchemeAcceptRule } from "../lessons-20261130";
import type { Rule } from "../../domain/Rule";

function run(rule: Rule, code: string, filePath = "src/adapters/storage/example.ts") {
  const project = new Project({ useInMemoryFileSystem: true });
  const ast = project.createSourceFile(filePath, code);
  return rule.check({ filePath, ast });
}

const HTTP = 'u.protocol === "http:"';
const LIST = '["http:", "https:"].includes(u.protocol)';
const FLAG = "process.env.R2_ALLOW_INSECURE_HTTP";

describe("HttpSchemeAcceptRule: an opt-in flag never exempts in code", () => {
  // Each shape was either an exempted guard or a bypass of the exemption the rule used to have.
  test.each([
    `if (${HTTP} && ${FLAG} !== "true") { throw new Error("refused"); }`,
    `if (${HTTP} && ${FLAG} === "true") { send(secret); }`,
    `if (${HTTP} && ${FLAG}) { send(secret); }`,
    `if (${HTTP} && ${FLAG} !== "true") { return send(secret); }`,
    `if (!(${HTTP} && ${FLAG} !== "true")) { throw new Error("x"); } send(secret);`,
    `if (${HTTP} && ${FLAG} === "true") { log(); } else { send(secret); }`,
    `if (isProd && ${HTTP} && ${FLAG} !== "true") { throw new Error("x"); } send(secret);`,
    `try { if (${HTTP} && ${FLAG} !== "true") throw new Error("x"); } catch { send(secret); }`,
    `if ((${HTTP} && ${FLAG} === "true") || isTrusted) { send(secret); }`,
    `if (${HTTP} && (${FLAG} ?? "true") === "true") { send(secret); }`,
    `if (${HTTP} && !opts.allowInsecure === true) { send(secret); }`,
    `if (${LIST} && ${FLAG} === "true") { send(secret); }`,
    `const isLoopback = u.hostname === "localhost"; if (${HTTP} && isLoopback) { send(secret); }`,
    `if (${HTTP}) { /* local dev only: localhost */ send(secret); }`,
  ])("flags once: %s", (code) => {
    expect(run(HttpSchemeAcceptRule, `function f() { ${code} }`)).toHaveLength(1);
  });

  test.each([
    'if (u.protocol !== "https:") { throw new Error("https only"); }',
    'if (u.protocol === "https:") { send(secret); }',
  ])("does not flag an https-only check: %s", (code) => {
    expect(run(HttpSchemeAcceptRule, `function f() { ${code} }`)).toHaveLength(0);
  });
});
