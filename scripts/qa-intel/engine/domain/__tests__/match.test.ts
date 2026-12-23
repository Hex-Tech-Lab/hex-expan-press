import { describe, expect, test } from "vitest";
import { matchOf, matchOfLines } from "../match";

describe("matchOf", () => {
  test("collapses all whitespace so reformatted TypeScript keeps its identity", () => {
    expect(matchOf("if (a === 1) { return true; }")).toBe(matchOf("if (a === 1) {\n  return true;\n}"));
  });

  test("gives a different identity when code changes", () => {
    expect(matchOf("if (a === 1) { return true; }")).not.toBe(matchOf("if (a === 2) { return true; }"));
  });
});

describe("matchOfLines", () => {
  test("keeps line breaks so a single line and two lines do not collide", () => {
    expect(matchOfLines("echo skipping exit 0")).not.toBe(matchOfLines("echo skipping\nexit 0"));
  });

  test("collapses spaces and tabs within a line and trims each line", () => {
    expect(matchOfLines("  echo\t\tskipping  \n\t exit   0  ")).toBe(matchOfLines("echo skipping\nexit 0"));
  });

  test("preserves line order", () => {
    expect(matchOfLines("echo a\nexit 0")).not.toBe(matchOfLines("exit 0\necho a"));
  });

  test("treats CRLF and LF line breaks the same", () => {
    expect(matchOfLines("echo skipping\r\nexit 0")).toBe(matchOfLines("echo skipping\nexit 0"));
  });
});
