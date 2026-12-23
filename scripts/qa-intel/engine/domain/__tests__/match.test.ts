import { describe, expect, test } from "vitest";
import { Project } from "ts-morph";
import { matchOf as matchOfNode, matchOfLines } from "../match";

const matchOf = (code: string) =>
  matchOfNode(new Project({ useInMemoryFileSystem: true }).createSourceFile("m.tsx", code).getStatements()[0]!);

describe("matchOf", () => {
  test("collapses all whitespace so reformatted TypeScript keeps its identity", () => {
    expect(matchOf("if (a === 1) { return true; }")).toBe(matchOf("if (a === 1) {\n  return true;\n}"));
  });

  test("gives a different identity when code changes", () => {
    expect(matchOf("if (a === 1) { return true; }")).not.toBe(matchOf("if (a === 2) { return true; }"));
  });

  test.each([
    ["string", 'const a = "x  y";', 'const a = "x y";'],
    ["template", "const a = `x\n${b}  y`;", "const a = `x ${b} y`;"],
    ["plain template", "const a = `x  y`;", "const a = `x y`;"],
    ["regex", "const a = /x  y/;", "const a = /x y/;"],
    ["JSX text start", "const a = <b>  x</b>;", "const a = <b> x</b>;"],
    ["JSX text", "const a = <b>x  y</b>;", "const a = <b>x y</b>;"],
  ])("white space inside a %s is part of the identity", (_kind, reviewed, changed) => {
    expect(matchOf(changed)).not.toBe(matchOf(reviewed));
  });

  test("code around a literal can still be reformatted", () => {
    expect(matchOf('f("x  y",   `a ${ b }`);')).toBe(matchOf('f("x  y",\n  `a ${\n b }`);'));
  });
});

describe("matchOfLines", () => {
  test("keeps line breaks so a single line and two lines do not collide", () => {
    expect(matchOfLines("echo skipping exit 0")).not.toBe(matchOfLines("echo skipping\nexit 0"));
  });

  test("trims each line, so indentation does not count", () => {
    expect(matchOfLines("  echo skipping  \n\t exit 0  ")).toBe(matchOfLines("echo skipping\nexit 0"));
  });

  test("keeps spaces inside a line, because they can be in a quoted argument", () => {
    expect(matchOfLines('[ "$X" = "a  b" ]')).not.toBe(matchOfLines('[ "$X" = "a b" ]'));
  });

  test("preserves line order", () => {
    expect(matchOfLines("echo a\nexit 0")).not.toBe(matchOfLines("exit 0\necho a"));
  });

  test("treats CRLF and LF line breaks the same", () => {
    expect(matchOfLines("echo skipping\r\nexit 0")).toBe(matchOfLines("echo skipping\nexit 0"));
  });
});
