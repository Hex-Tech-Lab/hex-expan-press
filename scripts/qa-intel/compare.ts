/** The part of a finding that `--compare` keys on. */
export interface ComparableFinding {
  file: string;
  title: string;
  /** Identity of the matched code. Absent for rules that do not report one. */
  match?: string;
}

/** A baseline entry. A reviewed one carries the reason it was accepted. */
export interface BaselineEntry extends ComparableFinding {
  reason?: string;
}

/**
 * Findings in the scan that the baseline does not account for.
 *
 * The baseline is a multiset: each baseline entry covers one copy of its (file, title, match).
 * A scan copy beyond the baseline count is new, so a second copy of an accepted finding fails the gate.
 * A finding that names its code is covered only by an entry for that same code: other code with the same file and title, or an
 * entry that names no code, does not cover it. Such an entry also needs a reason: a refresh writes changed code without one, and
 * that must not accept it.
 * Fewer copies than the baseline is not a failure. The key is JSON-encoded so a colon inside
 * a field cannot make two different findings collide.
 */
export function newFindingsAgainstBaseline<T extends ComparableFinding>(findings: readonly T[], baseline: readonly BaselineEntry[]): T[] {
  const remaining = byKey(baseline.filter((entry) => entry.match === undefined || isReviewed(entry)));
  return findings.filter((finding) => remaining.get(findingKey(finding))?.shift() === undefined);
}

/**
 * The entries a baseline refresh writes: every current finding, where one that was already reviewed keeps its reviewed entry,
 * reason included. A finding whose code changed has no reviewed entry and is written without a reason.
 */
export function refreshedBaseline<T extends ComparableFinding>(findings: readonly T[], previous: readonly BaselineEntry[]): (T | BaselineEntry)[] {
  const reviewed = byKey(previous.filter(isReviewed));
  return findings.map((finding) => reviewed.get(findingKey(finding))?.shift() ?? finding);
}

/** Only a non-blank string reason marks an entry as reviewed. */
function isReviewed(entry: BaselineEntry): boolean {
  return typeof entry.reason === "string" && entry.reason.trim().length > 0;
}

function byKey<E extends ComparableFinding>(entries: readonly E[]): Map<string, E[]> {
  const map = new Map<string, E[]>();
  for (const entry of entries) {
    const key = findingKey(entry);
    const same = map.get(key);
    if (same) same.push(entry);
    else map.set(key, [entry]);
  }
  return map;
}

function findingKey(finding: ComparableFinding): string {
  return JSON.stringify([finding.file, finding.title, finding.match ?? null]);
}
