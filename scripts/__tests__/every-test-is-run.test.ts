import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { matchesGlob } from "node:path";
import { describe, expect, it } from "vitest";
import config from "../../vitest.config";

/**
 * PR #226: a new test file lay outside every `include` pattern. It looked like proof and was never run.
 * Every tracked test file must be collected by vitest, or be named in a CI step, or stand below with the reason.
 */
const NOT_IN_CI: ReadonlyArray<{ glob: string; reason: string }> = [
  { glob: "web/e2e/**", reason: "Playwright; run by hand with `pnpm run test:e2e` and `pnpm run test:a11y`" },
];
const TEST_FILE = /\.(test|spec)\.[cm]?[jt]sx?$|(^|\/)test_[^/]*\.py$/;

const include = (config as { test: { include: string[] } }).test.include;
const workflows = execFileSync("git", ["ls-files", ".github/workflows/*.yml"], { encoding: "utf8" }).trim().split("\n").map((f) => readFileSync(f, "utf8")).join("\n");
/** A `run:` line of a workflow that names this file, or a pattern with one * for its name. */
const namedInCi = (file: string): boolean => {
  const words = workflows.split("\n").filter((line) => !line.trim().startsWith("#")).flatMap((line) => line.split(/\s+/));
  return words.some((word) => word === file || (word.includes("*") && matchesGlob(file, word)));
};
const isRun = (file: string): boolean =>
  (/\.test\.ts$/.test(file) && include.some((glob) => matchesGlob(file, glob))) || namedInCi(file) || NOT_IN_CI.some(({ glob }) => matchesGlob(file, glob));

describe("every test file is run", () => {
  it("finds no test that no runner collects", () => {
    const files = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard"], { encoding: "utf8" }).split("\n").filter((f) => TEST_FILE.test(f));
    expect(files.length).toBeGreaterThan(300);
    expect(files.filter((f) => !isRun(f))).toEqual([]);
  });

  it("would have caught the file of PR #226, and a .test.tsx that the patterns do not cover", () => {
    expect(isRun("src/domain/legal_name.test.ts")).toBe(false);
    expect(isRun("web/__tests__/page.test.tsx")).toBe(false);
  });
});
