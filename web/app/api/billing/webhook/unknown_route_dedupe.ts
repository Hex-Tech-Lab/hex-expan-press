// Once-per-process record of the unknown-route and unauthenticated-reject tags already sent to Sentry (PR1 convergence item 3, plan W1-27).
//
// The webhook endpoint is unauthenticated, so every request to an unknown route or unauthenticated reject would otherwise send one Sentry event.
// The console line still gets every request; Sentry gets at most maxTags distinct tags per group and process, so at most
// twice maxTags in all. Once a group reaches maxTags, its new tags are refused (console-only) rather than evicted, so cycling distinct
// tags cannot exceed the cap.

// Unknown routes and unauthenticated rejects are counted apart (ultrareview finding 5, PR 206): anyone can invent route names, so junk
// routes that fill their own cap must not silence a real provider's failing signatures. Those tags name a registered provider and a
// status, so they cannot fill theirs.
export type ReportGroup = "route" | "unauth";
const reportedTags: Record<ReportGroup, Set<string>> = { route: new Set(), unauth: new Set() };

/**
 * True when this tag has not been sent to Sentry in this process and its group's cap (maxTags) has not been reached.
 * Records the tag when true; returns false once seen or at cap so the caller writes its console line only.
 */
export function claimUnknownRouteReport(tag: string, maxTags: number, group: ReportGroup = "route"): boolean {
  const reported = reportedTags[group];
  if (reported.has(tag) || reported.size >= maxTags) return false;
  reported.add(tag);
  return true;
}

/** Test-only: forgets every recorded tag, so each test starts from an empty record. */
export function resetUnknownRouteReportsForTest(): void {
  for (const group of Object.values(reportedTags)) group.clear();
}
