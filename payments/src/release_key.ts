/**
 * The address of a release file holds the file's SHA-256 as a folder, for example release/<sha256>/ExpanPress_Title_Author_2027.pdf.
 * A changed file therefore gets a new address, and the file behind an address a creator approved, or a buyer paid for, never changes.
 */
const FINGERPRINT_FOLDER = /(?:^|\/)([0-9a-f]{64})\/[^/]+$/;

/** "." or ".." as a part, an empty part (a slash at the start or two together), a part that starts or ends with a space, or a character such
 *  as "%", "?" or "#": the two stores can read these differently, so they could be asked for another file. */
const UNSAFE = /(?:^|\/)\.\.?(?:\/|$)|^\/|\/\/|(?:^|\/) | (?:\/|$)|[^A-Za-z0-9_./ -]/;

/** The SHA-256 the address names, or null for an address without one. */
export function releaseKeyFingerprint(path: string): string | null {
  if (UNSAFE.test(path)) return null;
  return FINGERPRINT_FOLDER.exec(path)?.[1] ?? null;
}

/** Only a PDF can carry a buyer's mark. A book in another format is sold as the shared file. */
export const isPdfRelease = (path: string): boolean => /\.pdf$/i.test(path);

/** True for an address with a folder that holds 64 hex digits from which no fingerprint can be read: it looks approved, but nothing checks its bytes. */
export function hasUnreadableFingerprint(path: string): boolean {
  return /[0-9a-f]{64}[^/]*\//i.test(path) && releaseKeyFingerprint(path) === null;
}
