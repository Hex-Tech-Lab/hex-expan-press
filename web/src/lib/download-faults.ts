/*
 * Download-route fault helpers (audit H4, 2026-12-19). They live outside the route file because a Next route module may export
 * only its handlers and route config.
 */

// Per-process throttle on fault reports, used by the download route and proxy.ts: both are public, so an outage hit by many
// requests must not send one Sentry event per request. Each reason reports at most once per window; the next report counts what
// it skipped. Time is counted on a clock that never jumps, so a corrected system time cannot mute the reports.
const REPORT_WINDOW_MS = 60_000;
const lastReported = new Map<string, { at: number; suppressed: number }>();

/** Whether this failure may be reported now, and how many of the same reason were skipped since the last report. */
export function takeReportSlot(reason: string, now: number = performance.now()): { report: boolean; suppressed: number } {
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

// The path as it appears in a URL, or percent-encoded inside another URL's query. Each slash may be either.
const DOWNLOAD_PATH_RE = /(\/|%2F)books(\/|%2F)d(\/|%2F)[A-Za-z0-9_-]+/gi;
// The older /d/{token} links, which next.config.ts redirects. The prefix is generic, so only an exact token (TOKEN_RE) matches.
const LEGACY_PATH_RE = /(\/|%2F)d(\/|%2F)[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/gi;

// /books/unsubscribe/{hash}: the hash stands for one buyer's address (ADR 0124).
const UNSUBSCRIBE_PATH_RE = /(\/|%2F)books(\/|%2F)unsubscribe(\/|%2F)[A-Za-z0-9_-]+/gi;

// Next.js writes the page address with its query into these two fields itself, so the SDK's urlQueryParams: false does not reach
// them. A query can carry an email address. A value is a string, or { value } once the SDK has typed it.
const ADDRESS_KEYS = new Set(["http.target", "request_path"]);
const withoutQuery = (value: unknown): unknown => {
  const cut = (address: string): string => address.split("?", 1)[0];
  if (typeof value === "string") return cut(value);
  if (typeof value === "object" && value !== null && "value" in value && typeof value.value === "string") return { ...value, value: cut(value.value) };
  return value;
};

/**
 * The download token is a bearer secret, so /books/d/{token} and the older /d/{token} are masked in every string Sentry is about
 * to send. The server, edge and browser configs all use this, so this file must not import server-only code. It is their beforeSend
 * AND beforeSendSpan: the SDK records the incoming path on the request's own trace span (url.full, url.path), which is sent apart
 * from any error event, so masking only the reported error leaves the token in the trace. The whole payload is walked rather than a
 * list of fields, because the SDK and its integrations choose where they put the URL. Returns a copy. sdkProcessingMetadata holds
 * live SDK objects and is dropped by the SDK before sending, so it is passed through as is. The two ADDRESS_KEYS also lose their query.
 */
export function redactDownloadTokens<T>(payload: T): T {
  const seen = new WeakMap<object, unknown>();
  const walk = (value: unknown): unknown => {
    if (typeof value === "string") return value.replace(DOWNLOAD_PATH_RE, "$1books$2d$3[token]").replace(LEGACY_PATH_RE, "$1d$2[token]").replace(UNSUBSCRIBE_PATH_RE, "$1books$2unsubscribe$3[address]");
    if (typeof value !== "object" || value === null) return value;
    const done = seen.get(value);
    if (done !== undefined) return done;
    if (Array.isArray(value)) {
      const list: unknown[] = [];
      seen.set(value, list);
      for (const item of value) list.push(walk(item));
      return list;
    }
    const proto: unknown = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return value;
    const copy: Record<string, unknown> = {};
    seen.set(value, copy);
    for (const [key, item] of Object.entries(value)) {
      copy[key] = key === "sdkProcessingMetadata" ? item : walk(ADDRESS_KEYS.has(key) ? withoutQuery(item) : item);
    }
    return copy;
  };
  return walk(payload) as T;
}
