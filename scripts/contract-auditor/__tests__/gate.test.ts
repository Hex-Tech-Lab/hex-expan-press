import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { buildBaseline, newCriticals, readBaseline, writeBaseline, type BaselineEntry } from "../gate";
import type { Finding } from "../rules";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "contract-gate-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const finding = (over: Partial<Finding>): Finding => ({
  rule: "R",
  severity: "critical",
  file: "a.ts",
  line: 1,
  why: "w",
  snippet: "s",
  fingerprint: "fp1",
  ...over,
});

describe("readBaseline", () => {
  test("a missing file is an empty baseline", () => {
    expect(readBaseline(join(dir, "none.json"))).toEqual([]);
  });

  test("a valid list is returned as entries", () => {
    const path = join(dir, "b.json");
    const entries: BaselineEntry[] = [{ fingerprint: "x", rule: "R", file: "f", snippet: "s", reason: "why" }];
    writeFileSync(path, JSON.stringify(entries));
    expect(readBaseline(path)).toEqual(entries);
  });

  test("malformed JSON throws (fail closed)", () => {
    const path = join(dir, "bad.json");
    writeFileSync(path, "{not json");
    expect(() => readBaseline(path)).toThrow();
  });

  test("a JSON object instead of a list throws, naming the file", () => {
    const path = join(dir, "obj.json");
    writeFileSync(path, JSON.stringify({ fingerprint: "x" }));
    expect(() => readBaseline(path)).toThrow("is not a list of complete accepted entries");
  });

  test("a list with an entry lacking a fingerprint throws", () => {
    const path = join(dir, "nofp.json");
    writeFileSync(path, JSON.stringify([{ rule: "R" }]));
    expect(() => readBaseline(path)).toThrow("is not a list of complete accepted entries");
  });

  test.each(["", "   "])("an entry with no written reason (%j) is refused, naming the count", (reason) => {
    const path = join(dir, "noreason.json");
    writeFileSync(path, JSON.stringify([{ fingerprint: "a", rule: "R", file: "f.ts", snippet: "s", reason }]));
    expect(() => readBaseline(path)).toThrow("has 1 accepted entry with no reason");
  });

  test("two unreasoned entries are counted in the plural", () => {
    const path = join(dir, "two-noreason.json");
    const entry = { rule: "R", file: "f.ts", snippet: "s", reason: "" };
    writeFileSync(path, JSON.stringify([{ ...entry, fingerprint: "a" }, { ...entry, fingerprint: "b" }]));
    expect(() => readBaseline(path)).toThrow("has 2 accepted entries with no reason");
  });

  test("an entry missing its file or snippet is refused as incomplete", () => {
    const path = join(dir, "partial.json");
    writeFileSync(path, JSON.stringify([{ fingerprint: "a", rule: "R", reason: "why" }]));
    expect(() => readBaseline(path)).toThrow("is not a list of complete accepted entries");
  });

  test("a list containing null throws", () => {
    const path = join(dir, "null.json");
    writeFileSync(path, JSON.stringify([null]));
    expect(() => readBaseline(path)).toThrow("is not a list of complete accepted entries");
  });
});

describe("buildBaseline", () => {
  test("accepts only criticals, and keeps a reason already written for the same fingerprint", () => {
    const findings = [
      finding({ fingerprint: "keep", snippet: "k" }),
      finding({ fingerprint: "new", snippet: "n" }),
      finding({ fingerprint: "warn", severity: "warning" }),
    ];
    const previous: BaselineEntry[] = [{ fingerprint: "keep", rule: "R", file: "a.ts", snippet: "k", reason: "documented" }];
    expect(buildBaseline(findings, previous)).toEqual([
      { fingerprint: "keep", rule: "R", file: "a.ts", snippet: "k", reason: "documented" },
      { fingerprint: "new", rule: "R", file: "a.ts", snippet: "n", reason: "" },
    ]);
  });

  test("a previous entry without a reason field gets an empty reason", () => {
    const previous = [{ fingerprint: "old", rule: "R", file: "a.ts", snippet: "s", reason: undefined }] as unknown as BaselineEntry[];
    expect(buildBaseline([finding({ fingerprint: "old" })], previous)[0]?.reason).toBe("");
  });
});

describe("newCriticals", () => {
  test("returns criticals whose fingerprint is not accepted", () => {
    const findings = [finding({ fingerprint: "a" }), finding({ fingerprint: "b" }), finding({ fingerprint: "c", severity: "warning" })];
    expect(newCriticals(findings, ["a"]).map((f) => f.fingerprint)).toEqual(["b"]);
  });

  test("an accepted entry covers one finding only: a second copy with the same fingerprint is new", () => {
    const findings = [finding({ fingerprint: "a" }), finding({ fingerprint: "a" })];
    expect(newCriticals(findings, ["a"]).map((f) => f.fingerprint)).toEqual(["a"]);
  });

  test("two accepted entries with one fingerprint cover two copies", () => {
    const findings = [finding({ fingerprint: "a" }), finding({ fingerprint: "a" })];
    expect(newCriticals(findings, ["a", "a"])).toEqual([]);
  });

  test("an accepted fingerprint with no matching finding changes nothing", () => {
    const findings = [finding({ fingerprint: "b" })];
    expect(newCriticals(findings, ["a"]).map((f) => f.fingerprint)).toEqual(["b"]);
  });
});

describe("writeBaseline", () => {
  test("writes pretty JSON with a trailing newline", () => {
    const path = join(dir, "out.json");
    writeBaseline(path, [{ fingerprint: "z", rule: "R", file: "f", snippet: "s", reason: "r" }]);
    expect(readFileSync(path, "utf-8").endsWith("]\n")).toBe(true);
    expect(JSON.parse(readFileSync(path, "utf-8"))[0].fingerprint).toBe("z");
  });

  test("replaces the old baseline instead of emptying it first", () => {
    const path = join(dir, "out.json");
    writeFileSync(path, "old");
    const before = statSync(path).ino;
    writeBaseline(path, []);
    expect(statSync(path).ino).not.toBe(before);
    expect(readFileSync(path, "utf-8")).toBe("[]\n");
  });
});
