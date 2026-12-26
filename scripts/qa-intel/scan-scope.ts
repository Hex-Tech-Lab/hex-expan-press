/**
 * TypeScript globs the full-mode scan walks. scripts/ops acts on live products and settings, so it is scanned. The rest of scripts/ is
 * my own tooling and is not listed, and SELF_SCAN_EXCLUDE in the runner keeps the scanner's own sources out of the diff-mode scan.
 */
export const FULL_MODE_CODE_GLOBS: readonly string[] = ["{web,worker}/**/*.{ts,tsx}", "payments/**/*.ts", "src/**/*.ts", "scripts/ops/**/*.ts"];

const normalizePath = (p: string): string => p.replace(/\\/g, "/");

/**
 * True when a TS/TSX path lies inside FULL_MODE_CODE_GLOBS. Diff mode applies it so a change is judged against the same file set
 * the baseline covers (audit H6, 2026-12-19): root pipeline scripts and scripts/ (all but scripts/ops) sit outside the full scan, so the baseline holds
 * none of their findings, and a diff scan that read them reported every old finding there as new. Keep in step with the globs.
 */
export function codeFileInFullScope(file: string): boolean {
  const normalized = normalizePath(file);
  // glob.sync skips dot-prefixed paths and the full scan ignores node_modules, so diff mode skips them too.
  if (normalized.split("/").some((segment) => segment === "node_modules" || segment.startsWith("."))) return false;
  return /^(web|worker)\/.+\.tsx?$/.test(normalized) || /^(payments|src|scripts\/ops)\/.+\.ts$/.test(normalized);
}

/**
 * Diff filter for name-only scans. R (renamed) is included: a file that was moved and edited keeps its defects,
 * and git reports it under status R, so ACM alone would drop it from the scan.
 */
export const DIFF_NAME_FILTER = "ACMR";

/** Argument list for `git diff --name-only` over the given revision range. */
export function diffNameOnlyArgs(...revisions: readonly string[]): string[] {
  return ["diff", "--name-only", `--diff-filter=${DIFF_NAME_FILTER}`, ...revisions];
}

/** Keeps only the paths git tracks. A full-mode scan must not pick up untracked local files. */
export function restrictToTracked(files: readonly string[], tracked: readonly string[]): string[] {
  const trackedSet = new Set(tracked.map(normalizePath));
  return files.map(normalizePath).filter((f) => trackedSet.has(f));
}

/** Why --baseline is refused for this mode, or null when it is allowed. A partial scan must never overwrite the full baseline. */
export function baselineRefusal(mode: string): string | null {
  if (mode === "full" || mode === "watch") return null;
  return `❌ qa-intel: --baseline is only allowed in full or watch mode. Mode "${mode}" scans a subset, and writing it would replace the full-repo .qa-intel/baseline.json.`;
}
