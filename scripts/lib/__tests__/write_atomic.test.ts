import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { writeAtomic } from "../write_atomic";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "write-atomic-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("writeAtomic", () => {
  test("creates a file that does not exist", () => {
    writeAtomic(join(dir, "a.json"), "[]\n");
    expect(readFileSync(join(dir, "a.json"), "utf8")).toBe("[]\n");
    expect(readdirSync(dir)).toEqual(["a.json"]);
  });

  test("replaces the file instead of emptying it first", () => {
    const file = join(dir, "a.json");
    writeFileSync(file, "old");
    const before = statSync(file).ino;
    writeAtomic(file, "[]\n");
    expect(statSync(file).ino).not.toBe(before);
    expect(readFileSync(file, "utf8")).toBe("[]\n");
  });

  test("a failed replace throws and leaves no temporary file", () => {
    mkdirSync(join(dir, "target")); // a file cannot be renamed over a directory
    expect(() => writeAtomic(join(dir, "target"), "x")).toThrow();
    expect(readdirSync(dir)).toEqual(["target"]);
  });
});
