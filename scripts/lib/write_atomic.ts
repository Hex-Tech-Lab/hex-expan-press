import { renameSync, rmSync, writeFileSync } from "node:fs";

/**
 * Replaces a text file: the text goes to a new file beside it, which is then renamed over it. If the program stops part way, the
 * old file is still whole, but the temporary file can stay behind. A power cut is not covered, because nothing is forced to disk.
 * A failed attempt throws, after trying to remove its temporary file; if that removal fails too, its error is the one thrown. A
 * symbolic link is replaced by a plain file, and the new file gets the default permissions, not those of the old one.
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
