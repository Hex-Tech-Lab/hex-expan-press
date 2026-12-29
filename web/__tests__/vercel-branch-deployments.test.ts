import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const config = JSON.parse(readFileSync(new URL("../vercel.json", import.meta.url), "utf8")) as {
  git: { deploymentEnabled: Record<string, boolean> };
};
const rules = Object.entries(config.git.deploymentEnabled);

// A branch that matches no rule is deployed. main must match none: with a catch-all rule its merge was not deployed (ADR 0102).
describe("Vercel deploys main and no work branch", () => {
  it("holds only switched-off rules for a named branch prefix, so none can match main", () => {
    expect(rules.length).toBeGreaterThan(0);
    for (const [pattern, enabled] of rules) {
      expect(pattern).toMatch(/^[a-z]+\/\*\*$/);
      expect(enabled).toBe(false);
    }
  });

  it.each(["agy", "cc", "cl", "claude", "feat", "fix", "chore", "docs", "dependabot", "review"])("switches off %s/ branches", (prefix) => {
    expect(config.git.deploymentEnabled[`${prefix}/**`]).toBe(false);
  });
});

// engines.node overrides the Node version of a Vercel project: the live and the test site had different ones (ADR 0102, amendment).
it("the site and the repository name one Node version, the one that CI tests with", () => {
  const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
  const node = (path: string) => (JSON.parse(read(path)) as { engines?: { node?: string } }).engines?.node;
  const ci = /node-version: (\d+)/.exec(read("../../.github/workflows/ci.yml"))?.[1];
  expect(ci).toBeDefined();
  expect(node("../package.json")).toBe(`${ci}.x`);
  expect(node("../../package.json")).toBe(`${ci}.x`);
});
