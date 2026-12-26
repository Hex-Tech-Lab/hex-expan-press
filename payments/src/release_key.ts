/**
 * The address of a release file holds the file's SHA-256 as a folder, for example release/<sha256>/ExpanPress_Title_Author_2027.pdf.
 * A changed file therefore gets a new address, and the file behind an address a creator approved, or a buyer paid for, never changes.
 */
const FINGERPRINT_FOLDER = /(?:^|\/)([0-9a-f]{64})\/[^/]+$/;

/** "." or ".." as a part of the address: a web address drops it, so the store would be asked for another file. */
const DOT_PART = /(?:^|\/)\.\.?(?:\/|$)/;

/** The SHA-256 the address names, or null for an address without one. */
export function releaseKeyFingerprint(path: string): string | null {
  if (DOT_PART.test(path)) return null;
  return FINGERPRINT_FOLDER.exec(path)?.[1] ?? null;
}
