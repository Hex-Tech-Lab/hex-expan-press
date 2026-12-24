import { renameSync, rmSync, writeFileSync } from "node:fs";

/**
 * Replaces a text file: the text goes to a new file beside it, which is then renamed over it. The text is forced to disk before the
 * rename, so after a crash or a power cut the file holds the old text or the new one, not a part of it. The temporary file can stay
 * behind. A failed attempt throws, after trying to remove its temporary file; if that removal fails too, its error is the one thrown.
 * A symbolic link is replaced by a plain file, and the new file gets the default permissions, not those of the old one, so a
 * read-only file is replaced too.
 */
export function writeAtomic(file: string, text: string): void {
  const tmp = `${file}.tmp-${process.pid}`;
  try {
    // Bytes, because Node 24 ignores `flush` for a string written with encoding "utf8".
    writeFileSync(tmp, Buffer.from(text, "utf8"), { flush: true });
    renameSync(tmp, file);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}
