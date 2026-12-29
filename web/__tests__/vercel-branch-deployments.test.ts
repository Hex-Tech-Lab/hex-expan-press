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

  it.each(["agy", "backup", "cc", "cct", "chore", "ci", "cl", "claude", "dependabot", "docs", "feat", "feature", "fix", "ops", "review", "split", "test", "wip"])("switches off %s/ branches", (prefix) => {
    expect(config.git.deploymentEnabled[`${prefix}/**`]).toBe(false);
  });
});

// engines.node overrides the Node version of a Vercel project: the live and the test site had different ones (ADR 0102, amendment).
describe("one Node version: the frozen one", () => {
  const read = (path: string) => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");
  const major = (JSON.parse(read("tech-freeze.json")) as { runtime: { node: string } }).runtime.node.split(".")[0];

  it.each(["package.json", "web/package.json"])("%s tells Vercel to run it", (path) => {
    expect((JSON.parse(read(path)) as { engines?: { node?: string } }).engines?.node).toBe(`${major}.x`);
  });

  // real-browser-latency.yml is not in the list: it measures the live site with its own tool and installs nothing of this repository.
  it.each(["ci.yml", "browser-tests.yml", "library-audit.yml", "series_stream_recorder.yml"])("%s tests with it", (file) => {
    const versions = [...read(`.github/workflows/${file}`).matchAll(/^\s*(?:- )?node-version(?:-file)?: *["']?([^\s"'#]+)/gm)].map((m) => m[1]);
    expect(new Set(versions)).toEqual(new Set([major]));
  });
});
