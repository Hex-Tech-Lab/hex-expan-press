import { createHash } from "node:crypto";

/**
 * A short identity for the code a finding is about. Whitespace is collapsed, so reformatting keeps it; any other change to the
 * code gives a new one. A finding that carries it is accepted only by a baseline entry for the same code (compare.ts).
 */
export function matchOf(code: string): string {
  return createHash("sha256").update(code.replace(/\s+/g, " ").trim()).digest("hex").slice(0, 16);
}
