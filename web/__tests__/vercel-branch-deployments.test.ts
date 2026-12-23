import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const config = JSON.parse(readFileSync(new URL("../vercel.json", import.meta.url), "utf8")) as {
  git: { deploymentEnabled: Record<string, boolean> };
};

// Vercel deploys a branch when any rule that matches it is true, so one extra true rule would bring previews back (ADR 0102).
describe("Vercel deploys only main", () => {
  it("switches every branch off and main on, with no other rule", () => {
    expect(config.git.deploymentEnabled).toEqual({ "**": false, main: true });
  });
});
