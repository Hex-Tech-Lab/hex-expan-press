import { describe, expect, test } from "vitest";
import { Project } from "ts-morph";
import { HttpSchemeAcceptRule } from "../lessons-20261130";
import type { Rule } from "../../domain/Rule";

function run(rule: Rule, code: string, filePath = "src/adapters/storage/example.ts") {
  const project = new Project({ useInMemoryFileSystem: true });
  const ast = project.createSourceFile(filePath, code);
  return rule.check({ filePath, ast });
}

describe("HttpSchemeAcceptRule: explicit insecure opt-in (2026-12-01)", () => {
  test("exempts an http: check guarded by a named opt-in flag", () => {
    const code = `
      if (parsedUrl.protocol === "http:" && process.env.R2_ALLOW_INSECURE_HTTP !== "true") {
        throw new Error("plaintext endpoint refused");
      }
    `;
    expect(run(HttpSchemeAcceptRule, code)).toHaveLength(0);
  });

  test.each(['process.env.DISALLOW_INSECURE === "true"', "opts.disallowInsecure === true", "disallowInsecure"])(
    "does not exempt the opposite flag: %s",
    (flag) => {
      expect(run(HttpSchemeAcceptRule, `if (parsedUrl.protocol === "http:" && ${flag}) { send(secret); }`)).toHaveLength(1);
    },
  );

  test("does not exempt a bare http: accept just because its body mentions localhost", () => {
    const code = `
      if (parsedUrl.protocol === "http:") {
        // local dev only: localhost is handled elsewhere
        send(secret);
      }
    `;
    expect(run(HttpSchemeAcceptRule, code)).toHaveLength(1);
  });

  test("does not exempt an || chain that mentions localhost (audit F1)", () => {
    const code = `
      if (parsedUrl.protocol === "http:" || parsedUrl.hostname !== "localhost") { send(secret); }
    `;
    expect(run(HttpSchemeAcceptRule, code)).toHaveLength(1);
  });

  test("does not exempt an || chain that contains the opt-in flag (the flag cannot gate it)", () => {
    const code = `
      if (parsedUrl.protocol === "http:" || process.env.R2_ALLOW_INSECURE_HTTP === "true") { send(secret); }
    `;
    expect(run(HttpSchemeAcceptRule, code)).toHaveLength(1);
  });

  test("does not exempt a loopback text check: loopback exceptions are baseline entries with a reason", () => {
    const code = `
      const isLoopback = u.hostname === "localhost";
      if (u.protocol === "http:" && isLoopback) { send(secret); }
    `;
    expect(run(HttpSchemeAcceptRule, code)).toHaveLength(1);
  });

  test("exempts an http: accept that is only allowed when the opt-in flag is explicitly true", () => {
    const code = `
      if (parsedUrl.protocol === "http:" && process.env.R2_ALLOW_INSECURE_HTTP === "true") {
        send(secret);
      }
    `;
    expect(run(HttpSchemeAcceptRule, code)).toHaveLength(0);
  });

  test("exempts an http: accept that is only allowed when a boolean opt-in is the keyword true", () => {
    const code = `
      if (parsedUrl.protocol === "http:" && opts.allowInsecure === true) {
        send(secret);
      }
    `;
    expect(run(HttpSchemeAcceptRule, code)).toHaveLength(0);
  });

  test("flags an http: accept gated by a boolean opt-in compared to false (the flag being off must not exempt)", () => {
    const code = `
      if (parsedUrl.protocol === "http:" && opts.allowInsecure === false) {
        send(secret);
      }
    `;
    expect(run(HttpSchemeAcceptRule, code)).toHaveLength(1);
  });

  test("flags an http: accept gated by an inverted flag comparison (the flag being off must not exempt)", () => {
    const code = `
      if (parsedUrl.protocol === "http:" && process.env.R2_ALLOW_INSECURE_HTTP === "false") {
        send(secret);
      }
    `;
    expect(run(HttpSchemeAcceptRule, code)).toHaveLength(1);
  });

  test("flags an http: accept that the !== opt-in lets through when its guarded branch sends (no rejection)", () => {
    // Flag unset: the `!== "true"` test is true and the body still sends over plaintext.
    const code = `
      if (parsedUrl.protocol === "http:" && process.env.R2_ALLOW_INSECURE_HTTP !== "true") {
        send(secret);
      }
    `;
    expect(run(HttpSchemeAcceptRule, code)).toHaveLength(1);
  });

  test("flags an accept-position http: with a !== opt-in: the value is returned, nothing rejects", () => {
    const code = `
      export const ok = (p: string) => p === "https:" || (p === "http:" && env.R2_ALLOW_INSECURE_HTTP !== "true");
    `;
    expect(run(HttpSchemeAcceptRule, code)).toHaveLength(1);
  });

  test("exempts a !== opt-in when the guarded branch returns (rejects)", () => {
    const code = `
      if (parsedUrl.protocol === "http:" && process.env.R2_ALLOW_INSECURE_HTTP !== "true") {
        return null;
      }
    `;
    expect(run(HttpSchemeAcceptRule, code)).toHaveLength(0);
  });

  const guarded = (branch: string) =>
    `if (parsedUrl.protocol === "http:" && process.env.R2_ALLOW_INSECURE_HTTP !== "true") { ${branch} }`;

  test.each([
    "return send(secret);",
    "return true;",
    "return url;",
    "return [];",
  ])("flags a !== opt-in whose return carries a value (does not reject): %s", (branch) => {
    expect(run(HttpSchemeAcceptRule, guarded(branch))).toHaveLength(1);
  });

  test.each([
    "return;",
    "return false;",
    "return null;",
    "return undefined;",
    'throw new Error("plaintext endpoint refused");',
    'process.exit(1);',
  ])("exempts a !== opt-in whose guard rejects (%s)", (branch) => {
    expect(run(HttpSchemeAcceptRule, guarded(branch))).toHaveLength(0);
  });

  const HTTP = 'parsedUrl.protocol === "http:"';
  const OFF = 'process.env.R2_ALLOW_INSECURE_HTTP !== "true"';
  const ON = 'process.env.R2_ALLOW_INSECURE_HTTP === "true"';
  test.each([
    `if (!(${HTTP} && ${OFF})) { throw new Error("x"); } send(secret);`,
    `if (other || !(${HTTP} && ${OFF})) { throw new Error("x"); } send(secret);`,
    `if ((${HTTP} && ${OFF}) === false) { throw new Error("x"); } send(secret);`,
    `if (${HTTP} && ${ON}) { throw new Error("x"); } send(secret);`,
    `if (${HTTP} && ALLOW_INSECURE) { throw new Error("x"); } send(secret);`,
    `if (${HTTP} && config.allowInsecure) return; send(secret);`,
    `if (other || (${HTTP} && ${ON})) { throw new Error("x"); } send(secret);`,
    `const blocked = !(${HTTP} && ${ON});`,
    `const to = ${HTTP} && ${ON} ? refuse() : send(secret);`,
  ])("flags an opt-in used the wrong way round or behind a negation: %s", (code) => {
    expect(run(HttpSchemeAcceptRule, `function f() { ${code} }`)).toHaveLength(1);
  });

  test.each([
    `if (other || (${HTTP} && ${OFF})) { throw new Error("x"); } send(secret);`,
    `const ok = parsedUrl.protocol === "https:" || (${HTTP} && ${ON});`,
    `return ${HTTP} && ${ON};`,
    `if (${HTTP} && ${ON}) { send(secret); }`,
  ])("exempts an opt-in that matches its use: %s", (code) => {
    expect(run(HttpSchemeAcceptRule, `function f() { ${code} }`)).toHaveLength(0);
  });

  test("exempts an includes() allowlist that the explicit true opt-in gates", () => {
    const code = `
      if (["http:", "https:"].includes(parsedUrl.protocol) && process.env.R2_ALLOW_INSECURE_HTTP === "true") {
        send(secret);
      }
    `;
    expect(run(HttpSchemeAcceptRule, code)).toHaveLength(0);
  });

  test("exempts an includes() allowlist whose !== opt-in branch throws (rejects when the flag is off)", () => {
    const code = `
      if (["http:", "https:"].includes(parsedUrl.protocol) && process.env.R2_ALLOW_INSECURE_HTTP !== "true") {
        throw new Error("plaintext endpoint refused");
      }
    `;
    expect(run(HttpSchemeAcceptRule, code)).toHaveLength(0);
  });

  test("still flags a bare http: accept with no opt-in", () => {
    const code = `
      const ok = parsedUrl.protocol === "http:";
      if (ok) { send(secret); }
    `;
    expect(run(HttpSchemeAcceptRule, code)).toHaveLength(1);
  });
});
