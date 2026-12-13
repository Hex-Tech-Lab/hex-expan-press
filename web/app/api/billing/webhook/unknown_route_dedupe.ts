// Once-per-process record of the unknown-route and unauthenticated-reject tags already sent to Sentry (PR1 convergence item 3, plan W1-27).
//
// The webhook endpoint is unauthenticated, so every request to an unknown route or unauthenticated reject would otherwise send one Sentry event.
// The console line still gets every request; Sentry gets at most maxTags distinct tags per process. Once the Set reaches
// maxTags, new tags are refused (console-only) rather than evicted, so cycling distinct tags cannot exceed the cap.

const reportedTags = new Set<string>();

/**
 * True when this tag has not been sent to Sentry in this process and the per-process cap (maxTags) has not been reached.
 * Records the tag when true; returns false once seen or at cap so the caller writes its console line only.
 */
export function claimUnknownRouteReport(tag: string, maxTags: number): boolean {
  if (reportedTags.has(tag)) return false;
  if (reportedTags.size >= maxTags) return false;
  reportedTags.add(tag);
  return true;
}

/** Test-only: forgets every recorded tag, so each test starts from an empty record. */
export function resetUnknownRouteReportsForTest(): void {
  reportedTags.clear();
}
