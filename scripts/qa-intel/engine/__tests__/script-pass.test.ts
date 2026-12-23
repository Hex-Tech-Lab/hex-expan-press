import { describe, expect, it } from "vitest";
import * as registered from "../rules/index";
import { rulesForScriptFile, runScriptPass, scriptLanguageOf } from "../infra/ScriptPass";

// The rules the runner reads (scripts/qa-intel.ts builds its list from Object.values(rules/index)).
type RuleLike = { name: string; check: unknown; languages?: readonly string[] };
const allRules = (Object.values(registered) as unknown[]).filter(
  (r): r is RuleLike => typeof r === "object" && r !== null && "name" in r && "check" in r,
);

const SH_ONLY = "lessons-20261201-shell-substitution-fail-open";
const SH_AND_PY = "lessons-20261201-common-dir-parent-as-checkout";

describe("scriptLanguageOf (the script pass language of a text file)", () => {
  it("classifies .sh and .py files and nothing else", () => {
    expect(scriptLanguageOf("scripts/install_commit_guard.sh")).toBe("sh");
    expect(scriptLanguageOf("scripts/lessons/classify_review_findings.py")).toBe("py");
    expect(scriptLanguageOf("src/a.ts")).toBeUndefined();
    expect(scriptLanguageOf("docs/notes.sh.md")).toBeUndefined();
    expect(scriptLanguageOf("scripts/run.shx")).toBeUndefined();
  });
});

describe("rulesForScriptFile (the language gate on the script pass)", () => {
  it("a .sh file reaches only rules that declare sh", () => {
    const selected = rulesForScriptFile("scripts/install_commit_guard.sh", allRules);
    expect(selected.map((r) => r.name)).toContain(SH_ONLY);
    for (const rule of selected) {
      expect(rule.languages, rule.name).toContain("sh");
    }
  });

  it("a .py file reaches only rules that declare py, and never a sh-only rule", () => {
    const selected = rulesForScriptFile("scripts/lessons/classify_review_findings.py", allRules);
    const names = selected.map((r) => r.name);
    expect(names).toContain(SH_AND_PY);
    expect(names).not.toContain(SH_ONLY);
    for (const rule of selected) {
      expect(rule.languages, rule.name).toContain("py");
    }
  });

  it("a TypeScript or Markdown file reaches no script rule", () => {
    expect(rulesForScriptFile("src/a.ts", allRules)).toEqual([]);
    expect(rulesForScriptFile("docs/a.md", allRules)).toEqual([]);
  });

  it("a rule that declares no language never receives a script", () => {
    const noLanguages: RuleLike = { name: "no-languages", check: () => [] };
    expect(rulesForScriptFile("scripts/x.sh", [noLanguages])).toEqual([]);
    expect(rulesForScriptFile("scripts/x.py", [noLanguages])).toEqual([]);
  });
});

describe("runScriptPass (the dispatch the runner calls)", () => {
  const rule = (name: string, languages?: string[]) => ({
    name,
    languages,
    check: (ctx: { filePath: string; ast: { getText(): string }; allFiles: string[] }) => [
      `${name}:${ctx.filePath}:${ctx.ast.getText()}:${ctx.allFiles.length}`,
    ],
  });

  it("runs each script through its own language's rules only, and reads no other file", () => {
    const read: string[] = [];
    const out = runScriptPass(
      ["a.sh", "b.py", "c.md", "d.ts"],
      [rule("sh", ["sh"]), rule("py", ["py"]), rule("ts", ["ts"]), rule("none")],
      (f) => { read.push(f); return `text of ${f}`; },
    );
    expect(out).toEqual(["sh:a.sh:text of a.sh:4", "py:b.py:text of b.py:4"]);
    expect(read).toEqual(["a.sh", "b.py"]);
  });

  it("lets a read error through, so an unreadable script never counts as clean", () => {
    expect(() => runScriptPass(["a.sh"], [rule("sh", ["sh"])], () => { throw new Error("EACCES"); })).toThrow("EACCES");
  });
});
