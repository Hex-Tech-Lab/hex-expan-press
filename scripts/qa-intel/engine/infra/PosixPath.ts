/**
 * Shared path normaliser for rule findings: backslashes become slashes and runs of
 * slashes collapse, so a finding's file path is the same on Windows and POSIX.
 * One definition for every rule; rule files import it rather than redefining it.
 */
export function normalizePosixPath(p: string): string {
  return p.replace(/\\/g, "/").replace(/\/+/g, "/");
}
