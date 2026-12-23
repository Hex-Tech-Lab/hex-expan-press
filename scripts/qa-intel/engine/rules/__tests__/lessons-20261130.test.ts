import { describe, expect, test } from "vitest";
import { Project } from "ts-morph";
import * as legacyRules from "../index";
import {
  CatchReturnsEmptyRule,
  HttpSchemeAcceptRule,
  RegExpCtorUnguardedRule,
} from "../lessons-20261130";
import type { Rule } from "../../domain/Rule";

function run(rule: Rule, code: string, filePath = "scripts/example.ts") {
  const project = new Project({ useInMemoryFileSystem: true });
  const ast = project.createSourceFile(filePath, code);
  return rule.check({ filePath, ast });
}

describe("lessons-20261130 rules: production registration", () => {
  test("all three rules are in the registration set and use the file scope", () => {
    const registered = Object.values(legacyRules);
    for (const rule of [RegExpCtorUnguardedRule, HttpSchemeAcceptRule, CatchReturnsEmptyRule]) {
      expect(registered).toContain(rule);
      expect((rule as { scope?: string }).scope).toBe("file");
    }
  });
});

describe("RegExpCtorUnguardedRule (PR #129)", () => {
  test("flags a config-sourced property argument outside try", () => {
    const f = run(RegExpCtorUnguardedRule, `export function m(s: { storeSignalRegex: string }) { return new RegExp(s.storeSignalRegex); }`);
    expect(f).toHaveLength(1);
  });

  test("passes a plain identifier argument (noise guard)", () => {
    expect(run(RegExpCtorUnguardedRule, `export function m(p: string) { return new RegExp(p); }`)).toHaveLength(0);
  });

  test("flags a .source read from a config object: only a RegExp receiver is known-valid (audit F6)", () => {
    expect(run(RegExpCtorUnguardedRule, `export function m(cfg: { x: string }) { return new RegExp(cfg.x.source); }`)).toHaveLength(1);
  });

  test("passes a RegExp.source argument (always a valid pattern)", () => {
    expect(run(RegExpCtorUnguardedRule, `const re = /a/; export const r = new RegExp(re.source, "gi");`)).toHaveLength(0);
  });

  test("flags a .source read on a mutable binding reassigned from a regex literal", () => {
    const code = `export function m(cfg: { source: string }) {
      let re: RegExp | { source: string } = /a/;
      re = cfg;
      return new RegExp(re.source);
    }`;
    expect(run(RegExpCtorUnguardedRule, code)).toHaveLength(1);
  });

  test("passes a regex literal argument", () => {
    expect(run(RegExpCtorUnguardedRule, `export const r = new RegExp("^a$");`)).toHaveLength(0);
  });

  test("passes when the constructor sits inside the try block", () => {
    const code = `export function m(s: { x: string }) {
      try { return new RegExp(s.x); } catch { return null; }
    }`;
    expect(run(RegExpCtorUnguardedRule, code)).toHaveLength(0);
  });

  test("flags a constructor in a function returned from the try block: it runs after the catch is gone", () => {
    const code = `export function m(s: { x: string }) { try { return () => new RegExp(s.x); } catch { return null; } }`;
    expect(run(RegExpCtorUnguardedRule, code)).toHaveLength(1);
  });

  test.each([
    ["function expression", "return function () { return new RegExp(s.x); };"],
    ["function declaration", "function later() { return new RegExp(s.x); } return later;"],
    ["method", "return { later() { return new RegExp(s.x); } };"],
  ])("flags a constructor in a %s inside the try block", (_kind, body) => {
    const code = `export function m(s: { x: string }) { try { ${body} } catch { return null; } }`;
    expect(run(RegExpCtorUnguardedRule, code)).toHaveLength(1);
  });

  test("passes when the deferred function has its own try/catch", () => {
    const code = `export const m = (s: { x: string }) => () => { try { return new RegExp(s.x); } catch { return null; } };`;
    expect(run(RegExpCtorUnguardedRule, code)).toHaveLength(0);
  });

  test("passes a .source read from a parenthesised regex literal", () => {
    expect(run(RegExpCtorUnguardedRule, `const re = ((/a/)); export const r = new RegExp(re.source);`)).toHaveLength(0);
  });

  test("flags a constructor inside try/finally with no catch: the SyntaxError still escapes", () => {
    const code = `export function m(s: { x: string }) {
      try { return new RegExp(s.x); } finally { cleanup(); }
    }`;
    expect(run(RegExpCtorUnguardedRule, code)).toHaveLength(1);
  });

  test("passes a try/finally nested inside a try/catch, because the outer catch handles the error", () => {
    const code = `export function m(s: { x: string }) {
      try { try { return new RegExp(s.x); } finally { cleanup(); } } catch { return null; }
    }`;
    expect(run(RegExpCtorUnguardedRule, code)).toHaveLength(0);
  });

  test("flags a constructor in an instance-field initializer inside a try block", () => {
    const code = `export function m(cfg: { pattern: string }) {
      try { return class { regex = new RegExp(cfg.pattern); }; } catch { return null; }
    }`;
    expect(run(RegExpCtorUnguardedRule, code)).toHaveLength(1);
  });

  test("passes a constructor in a static initializer or computed property name inside a try block", () => {
    const staticField = `export function m(cfg: { pattern: string }) {
      try { return class { static regex = new RegExp(cfg.pattern); }; } catch { return null; }
    }`;
    const computedName = `export function m(cfg: { pattern: string }) {
      try { return class { [new RegExp(cfg.pattern).source] = 1; }; } catch { return null; }
    }`;
    expect(run(RegExpCtorUnguardedRule, staticField)).toHaveLength(0);
    expect(run(RegExpCtorUnguardedRule, computedName)).toHaveLength(0);
  });

  test("passes a constructor in a computed method or getter name inside a try block", () => {
    const computedMethod = `export function m(cfg: { pattern: string }) {
      try { return class { [new RegExp(cfg.pattern).source]() {} }; } catch { return null; }
    }`;
    const computedGetter = `export function m(cfg: { pattern: string }) {
      try { return class { get [new RegExp(cfg.pattern).source]() { return 1; } }; } catch { return null; }
    }`;
    expect(run(RegExpCtorUnguardedRule, computedMethod)).toHaveLength(0);
    expect(run(RegExpCtorUnguardedRule, computedGetter)).toHaveLength(0);
  });

  test("flags a constructor in a class method body inside a try block", () => {
    const methodBody = `export function m(cfg: { pattern: string }, name: string) {
      try { return class { [name]() { return new RegExp(cfg.pattern); } }; } catch { return null; }
    }`;
    const nestedComputedInBody = `export function m(cfg: { pattern: string }, name: string) {
      try { return class { [name]() { return { [new RegExp(cfg.pattern).source]: 1 }; } }; } catch { return null; }
    }`;
    expect(run(RegExpCtorUnguardedRule, methodBody)).toHaveLength(1);
    expect(run(RegExpCtorUnguardedRule, nestedComputedInBody)).toHaveLength(1);
  });
});

describe("HttpSchemeAcceptRule (PR #130)", () => {
  test("flags an allowlist that accepts http:", () => {
    const code = `export function ok(p: string) { return p === "http:" || p === "https:"; }`;
    const f = run(HttpSchemeAcceptRule, code);
    expect(f).toHaveLength(1);
    expect(f[0].severity).toBe("high");
  });

  test("flags includes() with http: in an allowlist", () => {
    const f = run(HttpSchemeAcceptRule, `export const ok = ["http:", "https:"].includes(p);`);
    expect(f).toHaveLength(1);
  });

  test("flags a loopback-guarded http: check: the dev exception is recorded in the baseline with a reason, not exempted by text", () => {
    const code = `export function ok(u: URL) { const isLoopback = u.hostname === "localhost"; return u.protocol !== "https:" && !(u.protocol === "http:" && isLoopback); }`;
    expect(run(HttpSchemeAcceptRule, code)).toHaveLength(1);
  });

  test("passes a rejection of http: (fail closed)", () => {
    const code = `export function ok(p: string) { if (p !== "https:") throw new Error("https only"); return true; }`;
    expect(run(HttpSchemeAcceptRule, code)).toHaveLength(0);
  });

  test("flags a bypass: the opt-in flag inside a parenthesised || does not exempt the http: accept", () => {
    const code = `export function ok(p: string, x: boolean) { return p === "http:" && (x || R2_ALLOW_INSECURE_HTTP); }`;
    expect(run(HttpSchemeAcceptRule, code)).toHaveLength(1);
  });

  test("flags an http: accept gated by an opt-in flag: a reviewed exception belongs in the baseline", () => {
    const code = `export function ok(p: string) { return p === "http:" && R2_ALLOW_INSECURE_HTTP; }`;
    expect(run(HttpSchemeAcceptRule, code)).toHaveLength(1);
  });

  test("flags an http: accept gated by a negated flag (the flag being off must not exempt)", () => {
    const code = `export function ok(p: string) { return p === "http:" && !R2_ALLOW_INSECURE_HTTP; }`;
    expect(run(HttpSchemeAcceptRule, code)).toHaveLength(1);
  });
});

describe("CatchReturnsEmptyRule (PR #129)", () => {
  test("flags a catch whose only statement returns an empty array", () => {
    const code = `export function rows() { try { return load(); } catch (e) { return []; } }`;
    const f = run(CatchReturnsEmptyRule, code);
    expect(f).toHaveLength(1);
    expect(f[0].title).toContain("swallows the error");
  });

  test("passes a catch that records the failure before returning", () => {
    const code = `export function rows() {
      try { return load(); } catch (e) { console.error(e); return []; }
    }`;
    expect(run(CatchReturnsEmptyRule, code)).toHaveLength(0);
  });
});

describe("finding identity: an accepted exception covers only the reviewed code", () => {
  const matchFor = (rule: Rule, code: string) => {
    const found = run(rule, code);
    expect(found).toHaveLength(1);
    expect(found[0]!.match).toMatch(/^[0-9a-f]{16}$/);
    return found[0]!.match;
  };

  test.each([
    ["protocol check", (then: string) => `export function m(u: URL) { if (u.protocol === "http:") { ${then} } }`],
    ["allowlist includes()", (then: string) => `export function m(u: URL) { if (["http:", "https:"].includes(u.protocol)) { ${then} } }`],
  ])("HttpSchemeAcceptRule %s: reformatting keeps the identity, a new branch body changes it", (_kind, code) => {
    const reviewed = matchFor(HttpSchemeAcceptRule, code("send(u);"));
    expect(matchFor(HttpSchemeAcceptRule, code("\n    send(u);\n  "))).toBe(reviewed);
    expect(matchFor(HttpSchemeAcceptRule, code("send(u, token);"))).not.toBe(reviewed);
  });

  test("CatchReturnsEmptyRule: reformatting keeps the identity, a new try body changes it", () => {
    const code = (body: string) => `export function m() { try { ${body} } catch { return []; } }`;
    const reviewed = matchFor(CatchReturnsEmptyRule, code("return a();"));
    expect(matchFor(CatchReturnsEmptyRule, code("\n    return a();\n  "))).toBe(reviewed);
    expect(matchFor(CatchReturnsEmptyRule, code("return b();"))).not.toBe(reviewed);
  });
});
