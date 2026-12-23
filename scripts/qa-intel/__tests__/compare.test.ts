import { describe, expect, test } from "vitest";
import { newFindingsAgainstBaseline, refreshedBaseline } from "../compare";
import { HttpSchemeAcceptRule } from "../engine/rules/lessons-20261130";
import { Project } from "ts-morph";

const f = (file: string, title: string, extra = "") => ({ file, title, why: extra });

describe("newFindingsAgainstBaseline", () => {
  test("a scan that matches the baseline has no new findings", () => {
    const baseline = [f("a.ts", "T1"), f("b.ts", "T2")];
    expect(newFindingsAgainstBaseline([f("b.ts", "T2"), f("a.ts", "T1")], baseline)).toEqual([]);
  });

  test("a finding with a new (file, title) key is new", () => {
    expect(newFindingsAgainstBaseline([f("a.ts", "T1"), f("a.ts", "T2")], [f("a.ts", "T1")])).toEqual([f("a.ts", "T2")]);
  });

  // R7: one baseline entry accounts for one copy, not every copy of the same (file, title).
  test("baseline has one copy, the scan has two: the second copy is new", () => {
    const scan = [f("a.ts", "T1", "first"), f("a.ts", "T1", "second")];
    expect(newFindingsAgainstBaseline(scan, [f("a.ts", "T1")])).toEqual([f("a.ts", "T1", "second")]);
  });

  test("two baseline copies cover two scan copies", () => {
    expect(newFindingsAgainstBaseline([f("a.ts", "T1"), f("a.ts", "T1")], [f("a.ts", "T1"), f("a.ts", "T1")])).toEqual([]);
  });

  test("fewer copies than the baseline is not a failure", () => {
    expect(newFindingsAgainstBaseline([f("a.ts", "T1")], [f("a.ts", "T1"), f("a.ts", "T1")])).toEqual([]);
  });

  test("the key separates file and title, so a colon inside either cannot collide", () => {
    expect(newFindingsAgainstBaseline([f("a.ts:x", "T")], [f("a.ts", "x:T")])).toEqual([f("a.ts:x", "T")]);
  });
});

/** The real http: rule on real source, so this covers the whole path from the rule to the baseline. */
const scan = (code: string) => {
  const ast = new Project({ useInMemoryFileSystem: true }).createSourceFile("r2.ts", code);
  return HttpSchemeAcceptRule.check({ filePath: "r2.ts", ast, graph: undefined, allFiles: [] } as never);
};
const GUARD = (name: string) => `if (${name}.protocol === "http:" && process.env.OPT_IN !== "true") { throw new Error("no http"); }`;

describe("an accepted exception covers only the code that was reviewed", () => {
  const found = scan([GUARD("a"), GUARD("a"), GUARD("a")].join("\n"));
  const accepted = found.map((finding) => ({ ...finding, reason: "reviewed" }));

  test("unchanged guards stay accepted, reformatted ones too", () => {
    expect(accepted).toHaveLength(3);
    expect(newFindingsAgainstBaseline(scan([GUARD("a"), GUARD("a"), GUARD("a").replace("{ ", "{\n    ").replace(" }", "\n}").replace("&& ", "&&\n  ")].join("\n")), accepted)).toEqual([]);
  });

  test("one guard replaced by another http: acceptance: same file, title and count, and it is reported", () => {
    const now = scan([GUARD("a"), 'const ok = a.protocol === "http:";', GUARD("a")].join("\n"));
    expect(now).toHaveLength(3);
    expect(newFindingsAgainstBaseline(now, accepted)).toEqual([now[1]]);
  });

  test("a guard whose body no longer rejects is reported", () => {
    const now = scan([GUARD("a"), GUARD("a"), GUARD("a").replace('throw new Error("no http");', "")].join("\n"));
    expect(newFindingsAgainstBaseline(now, accepted)).toEqual([now[2]]);
  });

  test("a refresh after a code change does not accept the changed code: it has no reason yet", () => {
    const changed = scan(GUARD("b"));
    const refreshed = refreshedBaseline(changed, accepted);
    expect(newFindingsAgainstBaseline(changed, refreshed)).toEqual(changed);
    expect(newFindingsAgainstBaseline(changed, refreshed.map((entry) => ({ ...entry, reason: " " })))).toEqual(changed);
    expect(newFindingsAgainstBaseline(changed, refreshed.map((entry) => ({ ...entry, reason: "loopback only" })))).toEqual([]);
  });

  test("an old entry that names no code does not cover a finding that does", () => {
    expect(newFindingsAgainstBaseline(accepted.slice(0, 1), [f("r2.ts", accepted[0].title)])).toHaveLength(1);
  });
});

describe("refreshedBaseline", () => {
  const reviewed = { ...f("a.ts", "T"), match: "m1", reason: "loopback only" };

  test("a reviewed entry survives a refresh with its reason, once per copy", () => {
    const now = { ...f("a.ts", "T"), match: "m1" };
    expect(refreshedBaseline([now, now], [reviewed])).toEqual([reviewed, now]);
  });

  test("changed code does not inherit the reason", () => {
    const now = { ...f("a.ts", "T"), match: "m2" };
    expect(refreshedBaseline([now], [reviewed])).toEqual([now]);
  });

  test("an entry without a reason is replaced by the current finding", () => {
    expect(refreshedBaseline([f("a.ts", "T", "new")], [f("a.ts", "T", "old")])).toEqual([f("a.ts", "T", "new")]);
  });

  test.each([
    ["empty string", ""],
    ["whitespace only", "   \t\n  "],
    ["non-string null", null],
    ["non-string number", 123],
  ])("an entry whose reason is %s is not treated as reviewed", (_label, reason) => {
    const current = { ...f("a.ts", "T", "new"), match: "m1" };
    const previous = { ...f("a.ts", "T", "old"), match: "m1", reason: reason as unknown as string };
    expect(refreshedBaseline([current], [previous])).toEqual([current]);
  });
});
