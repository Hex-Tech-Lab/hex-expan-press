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
  for (const part of [node, ...node.getDescendants()]) {
    if (!LITERAL_KINDS.has(part.getKind())) continue;
    // JSX text starts at its position: getStart() would skip its leading white space.
    const start = part.getKind() === SyntaxKind.JsxText ? part.getPos() : part.getStart();
    normalized += code.slice(position, start).replace(/\s+/g, " ") + code.slice(start, part.getEnd());
    position = part.getEnd();
  }
  return hash((normalized + code.slice(position, node.getEnd()).replace(/\s+/g, " ")).trim());
}

/**
 * A short identity for shell lines a finding is about. Each line is trimmed, so indentation does not count. Spaces inside a line
 * are kept, because they can sit in a quoted argument; line order and line breaks are kept so separate commands cannot hash alike.
 */
export function matchOfLines(code: string): string {
  const normalized = code
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => line.trim())
    .join("\n");
  return hash(normalized);
}
