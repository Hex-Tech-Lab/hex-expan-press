import { createHash } from "node:crypto";
import { SyntaxKind, type Node } from "ts-morph";

function hash(normalized: string): string {
  return createHash("sha256").update(normalized).digest("hex").slice(0, 16);
}

const COMMENT_KINDS = new Set<SyntaxKind>([SyntaxKind.JSDoc, SyntaxKind.SingleLineCommentTrivia, SyntaxKind.MultiLineCommentTrivia]);

/** The parsed code as nested lists of kind and token text. It holds no layout and no comments, so commented-out code is gone from it. */
function shapeOf(node: Node): unknown[] {
  const children = node.getChildren().filter((child) => !COMMENT_KINDS.has(child.getKind()));
  if (children.length > 0) return [node.getKindName(), ...children.map(shapeOf)];
  // JSX text starts at its position: getText() would leave out its leading white space.
  return [node.getKindName(), node.getKind() === SyntaxKind.JsxText ? node.getFullText() : node.getText()];
}

/**
 * A short identity for TypeScript code a finding is about, made from its syntax tree: reformatting and comments keep it, any
 * change to the code gives a new one. A finding that carries it is accepted only by a baseline entry for the same code (compare.ts).
 */
export function matchOf(node: Node): string {
  return hash(JSON.stringify(shapeOf(node)));
}

/** True when a quote, a here-document or a backslash may run on to the next line, where leading white space is then part of a value. */
function mayContinueText(line: string): boolean {
  return line.includes("<<") || line.includes("\\") || line.split("'").length % 2 === 0 || line.split('"').length % 2 === 0;
}

/**
 * A short identity for shell lines a finding is about. Each line is trimmed, so indentation does not count, unless a quoted
 * value or a backslash may carry on to the next line: then the text is kept as written. Spaces inside a line
 * are kept, because they can sit in a quoted argument; line order and line breaks are kept so separate commands cannot hash alike.
 */
export function matchOfLines(code: string): string {
  const lines = code.replace(/\r\n/g, "\n").split("\n");
  return hash((lines.some(mayContinueText) ? lines : lines.map((line) => line.trim())).join("\n"));
}
