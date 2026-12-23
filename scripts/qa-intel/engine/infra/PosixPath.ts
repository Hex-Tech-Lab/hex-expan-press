/**
 * Shared path normaliser for rule findings: backslashes become slashes and runs of
 * slashes collapse, so a finding's file path is the same on Windows and POSIX.
 * New rule files import it. lessons-20261009.ts and lessons-20261123.ts still have their own copy.
 */
export function normalizePosixPath(p: string): string {
  return p.replace(/\\/g, "/").replace(/\/+/g, "/");
}
