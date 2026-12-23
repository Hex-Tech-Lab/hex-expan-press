import { createHash } from "node:crypto";

function hash(normalized: string): string {
  return createHash("sha256").update(normalized).digest("hex").slice(0, 16);
}

/**
 * A short identity for TypeScript code a finding is about. Whitespace is collapsed, so reformatting keeps it; any other change to
 * the code gives a new one. A finding that carries it is accepted only by a baseline entry for the same code (compare.ts).
 */
export function matchOf(code: string): string {
  return hash(code.replace(/\s+/g, " ").trim());
}

/**
 * A short identity for shell lines a finding is about. Spaces and tabs within each line are collapsed and each line is trimmed,
 * while line order and line breaks are kept so separate commands cannot hash alike.
 */
export function matchOfLines(code: string): string {
  const normalized = code
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => line.replace(/[ \t]+/g, " ").trim())
    .join("\n");
  return hash(normalized);
}
