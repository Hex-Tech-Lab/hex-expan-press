import type { Event } from "@sentry/node";

/*
 * Download-route fault helpers (audit H4, 2026-12-19). They live outside the route file because a Next route module may export
 * only its handlers and route config.
 */

// Per-process throttle on download fault reports: the download route is public, so an outage hit by many token-shaped requests
// must not send one Sentry event per request. Each reason reports at most once per window; the next report counts what it skipped.
const REPORT_WINDOW_MS = 60_000;
const lastReported = new Map<string, { at: number; suppressed: number }>();

/** Whether this failure may be reported now, and how many of the same reason were skipped since the last report. */
export function takeReportSlot(reason: string, now: number = Date.now()): { report: boolean; suppressed: number } {
  const last = lastReported.get(reason);
  if (last && now - last.at < REPORT_WINDOW_MS) {
    last.suppressed += 1;
    return { report: false, suppressed: last.suppressed };
  }
  lastReported.set(reason, { at: now, suppressed: 0 });
  return { report: true, suppressed: last?.suppressed ?? 0 };
}

/** Test seam: clears the per-process report throttle. */
export function resetDownloadReportThrottle(): void {
  lastReported.clear();
}

const DOWNLOAD_PATH_RE = /\/books\/d\/[^/?#\s"]+/g;

/**
 * Sentry event processor: the download token is a bearer secret, so /books/d/{token} is masked in the request URL, request
 * headers, transaction, and breadcrumb messages and urls, the fields where Sentry records the incoming path. The route never
 * puts the token in a message, tag or extra, so other fields are not scanned.
 */
export function redactDownloadTokens(event: Event): Event {
  const mask = (v: string): string => v.replace(DOWNLOAD_PATH_RE, "/books/d/[token]");
  if (event.request?.url) event.request.url = mask(event.request.url);
  if (event.request?.headers) {
    for (const [k, v] of Object.entries(event.request.headers)) if (typeof v === "string") event.request.headers[k] = mask(v);
  }
  if (event.transaction) event.transaction = mask(event.transaction);
  for (const crumb of event.breadcrumbs ?? []) {
    if (crumb.message) crumb.message = mask(crumb.message);
    if (crumb.data && typeof crumb.data.url === "string") crumb.data.url = mask(crumb.data.url);
  }
  return event;
}
