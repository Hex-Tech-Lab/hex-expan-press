// Once-per-process record of the unknown-route tags already sent to Sentry (PR1 convergence item 3, plan W1-27).
//
// The webhook endpoint is unauthenticated, so every request to an unknown route would otherwise send one Sentry event.
// The console line still gets every request; Sentry gets one event per distinct sanitised route tag. The record is a Set
// in insertion order, bounded by the registry key unknown_route_sentry_max_tags. Past the cap the oldest tag is forgotten,
// so it may be reported again later. The cap bounds memory; it does not bound how many distinct tags an attacker can send.

const reportedTags = new Set<string>();

/**
 * True when this tag has not been sent to Sentry in this process. Records the tag, and first evicts the oldest tags while the
 * record is at or above maxTags. A false return means the caller writes its console line only.
 */
export function claimUnknownRouteReport(tag: string, maxTags: number): boolean {
  if (reportedTags.has(tag)) return false;
  while (reportedTags.size >= maxTags) {
    const oldest = reportedTags.values().next().value;
    if (oldest === undefined) break;
    reportedTags.delete(oldest);
  }
  reportedTags.add(tag);
  return true;
}

/** Test-only: forgets every recorded tag, so each test starts from an empty record. */
export function resetUnknownRouteReportsForTest(): void {
  reportedTags.clear();
}
