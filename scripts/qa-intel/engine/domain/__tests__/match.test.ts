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

  test("a line break that ends a statement is part of the identity", () => {
    const body = (b: string) => matchOf(`function m() { if (a) { ${b} } }`);
    expect(body("return\nsend(x);")).not.toBe(body("return send(x);"));
  });

  test("commenting code out changes the identity, editing a comment does not", () => {
    const body = (b: string) => matchOf(`function m() {\n  if (a) {\n${b}\n  }\n}`);
    const reviewed = body('    // note\n    throw new Error("no");');
    expect(body('    // note throw new Error("no");')).not.toBe(reviewed);
    expect(body('    /* throw new Error("no"); */')).not.toBe(reviewed);
    expect(body('    // another note\n    throw new Error("no");')).toBe(reviewed);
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

  test.each([
    ["single-quoted value", "printf '%s' 'a\n  b'\nexit 0", "printf '%s' 'a\n b'\nexit 0"],
    ["double-quoted value", 'echo "a\n  b"\nexit 0', 'echo "a\n b"\nexit 0'],
    ["here-document", "cat <<E\n  b\nE", "cat <<E\n b\nE"],
    ["command continued with a backslash", "echo a\\\n  b\nexit 0", "echo a\\\nb\nexit 0"],
  ])("keeps leading spaces in a %s that spans lines", (_kind, reviewed, changed) => {
    expect(matchOfLines(changed)).not.toBe(matchOfLines(reviewed));
  });

  test("trims no line when one of them holds a backslash", () => {
    expect(matchOfLines("echo x\n  exit 0\necho a\\")).not.toBe(matchOfLines("echo x\nexit 0\necho a\\"));
  });

  test("tells an escaped space at the end of a line from a backslash that continues it", () => {
    expect(matchOfLines("echo a\\ \nexit 0")).not.toBe(matchOfLines("echo a\\\nexit 0"));
  });

  test("preserves line order", () => {
    expect(matchOfLines("echo a\nexit 0")).not.toBe(matchOfLines("exit 0\necho a"));
  });

  test("treats CRLF and LF line breaks the same", () => {
    expect(matchOfLines("echo skipping\r\nexit 0")).toBe(matchOfLines("echo skipping\nexit 0"));
  });
});
