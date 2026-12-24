import { renameSync, rmSync, writeFileSync } from "node:fs";

/**
 * Replaces a text file in one step: the text goes to a new file beside it, which is then renamed over it. If the write stops
 * part way, the old file is still whole. A failed attempt removes its own temporary file and throws.
 */
export function writeAtomic(file: string, text: string): void {
  const tmp = `${file}.tmp-${process.pid}`;
  try {
    writeFileSync(tmp, text, "utf8");
    renameSync(tmp, file);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}
