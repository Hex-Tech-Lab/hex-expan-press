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
/** The commands of the `run:` steps: the rest of the line, or the deeper-indented lines after `run: |`. Triggers and paths are not commands. */
function runCommands(yaml: string): string[] {
  const commands: string[] = [];
  let block: number | undefined;
  for (const line of yaml.split("\n")) {
    const indent = line.search(/\S/);
    if (block !== undefined && indent !== -1 && indent <= block) block = undefined;
    const run = /^(\s*(?:- )?)run:\s*(.*)$/.exec(line);
    if (block !== undefined) {
      if (!line.trim().startsWith("#")) commands.push(line.trim());
    } else if (run && /^[|>]/.test(run[2])) block = run[1].length;
    else if (run) commands.push(run[2]);
  }
  return commands;
}
/** The words of the commands that run something. A name that is only printed or listed is not a run. */
const runWords = (commands: string[]): string[] =>
  commands.flatMap((command) => command.split(/&&|\|\||[;|]/)).filter((part) => !/^\s*(echo|printf|cat|ls|test|\[)\s/.test(part)).flatMap((part) => part.trim().split(/\s+/));
const words = runWords(runCommands(workflows));
/** A CI command that names this file, or a pattern with one * for its name. */
const namedInCi = (file: string): boolean => words.some((word) => word === file || (word.includes("*") && matchesGlob(file, word)));
const isRun = (file: string): boolean =>
  (/\.test\.ts$/.test(file) && include.some((glob) => matchesGlob(file, glob))) || namedInCi(file) || NOT_IN_CI.some(({ glob }) => matchesGlob(file, glob));

describe("every test file is run", () => {
  it("finds no test that no runner collects", () => {
    const files = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard"], { encoding: "utf8" }).split("\n").filter((f) => TEST_FILE.test(f));
    expect(files.length).toBeGreaterThan(300);
    expect(files.filter((f) => !isRun(f))).toEqual([]);
  });

  it("reads the commands of a workflow, not its triggers", () => {
    const yaml = "on:\n  push:\n    paths:\n      - scripts/a.py\njobs:\n  x:\n    steps:\n      - run: python3 b.py\n      - name: c\n        run: |\n          # python3 no.py\n          python3 c.py\n      - uses: d.py\n";
    expect(runCommands(yaml)).toEqual(["python3 b.py", "python3 c.py"]);
  });

  it("does not take a printed name for a run", () => {
    expect(runWords(['echo "skipping a.test.py" && python3 b.py', "ls c.py | wc -l"])).toEqual(["python3", "b.py", "wc", "-l"]);
  });

  it("would have caught the file of PR #226, and a .test.tsx that the patterns do not cover", () => {
    expect(isRun("src/domain/legal_name.test.ts")).toBe(false);
    expect(isRun("web/__tests__/page.test.tsx")).toBe(false);
  });
});
