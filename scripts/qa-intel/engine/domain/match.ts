import { createHash } from "node:crypto";
import { SyntaxKind, type Node } from "ts-morph";

/** Syntax whose text is a value: white space inside it is part of what the code does. */
const LITERAL_KINDS = new Set<SyntaxKind>([
  SyntaxKind.StringLiteral,
  SyntaxKind.NoSubstitutionTemplateLiteral,
  SyntaxKind.TemplateHead,
  SyntaxKind.TemplateMiddle,
  SyntaxKind.TemplateTail,
  SyntaxKind.RegularExpressionLiteral,
  SyntaxKind.JsxText,
]);

/** Statements that a line break alone can end. */
const LINE_ENDED_KINDS = new Set<SyntaxKind>([
  SyntaxKind.ReturnStatement,
  SyntaxKind.ThrowStatement,
  SyntaxKind.BreakStatement,
  SyntaxKind.ContinueStatement,
  SyntaxKind.ExpressionStatement,
  SyntaxKind.VariableStatement,
  SyntaxKind.DoStatement,
]);

interface FixedText {
  start: number;
  end: number;
  text: string;
}

/** Text the white space rule must not touch: a literal as written, and the semicolon a line break stands for. */
function fixedText(part: Node, code: string): FixedText | undefined {
  const kind = part.getKind();
  const end = part.getEnd();
  if (LINE_ENDED_KINDS.has(kind)) return code[end - 1] === ";" ? undefined : { start: end, end, text: ";" };
  if (!LITERAL_KINDS.has(kind)) return undefined;
  // JSX text starts at its position: getStart() would skip its leading white space.
  const start = kind === SyntaxKind.JsxText ? part.getPos() : part.getStart();
  return { start, end, text: code.slice(start, end) };
}

function hash(normalized: string): string {
  return createHash("sha256").update(normalized).digest("hex").slice(0, 16);
}

/**
 * A short identity for TypeScript code a finding is about. Whitespace outside literals is collapsed, so reformatting keeps it;
 * any other change, white space inside a string, template or regex included, gives a new one. A finding that carries it is accepted only by a baseline entry for the same code (compare.ts).
 */
export function matchOf(node: Node): string {
  const code = node.getSourceFile().getFullText();
  let position = node.getStart();
  let normalized = "";
  const fixed = [node, ...node.getDescendants()].map((part) => fixedText(part, code)).filter((part) => part !== undefined);
  for (const part of fixed.sort((a, b) => a.start - b.start || a.end - b.end)) {
    normalized += code.slice(position, part.start).replace(/\s+/g, " ") + part.text;
    position = part.end;
  }
  return hash((normalized + code.slice(position, node.getEnd()).replace(/\s+/g, " ")).trim());
}

/** True when a quote or a here-document may run on to the next line, where leading white space is then part of a value. */
function mayContinueText(line: string): boolean {
  return line.includes("<<") || line.split("'").length % 2 === 0 || line.split('"').length % 2 === 0;
}

/**
 * A short identity for shell lines a finding is about. Each line is trimmed, so indentation does not count, unless a quoted
 * value may span lines: then the text is kept as written. Spaces inside a line
 * are kept, because they can sit in a quoted argument; line order and line breaks are kept so separate commands cannot hash alike.
 */
export function matchOfLines(code: string): string {
  const lines = code.replace(/\r\n/g, "\n").split("\n");
  return hash((lines.some(mayContinueText) ? lines : lines.map((line) => line.trim())).join("\n"));
}
