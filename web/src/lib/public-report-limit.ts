import { takeReportSlot } from "./download-faults";

/** The labels the checkout puts on its reports: the route's own surface tag, and the fault reporter's areas (checkout_routes: a provider dropped from the choice). */
const CHECKOUT_AREAS: ReadonlySet<unknown> = new Set(["billing.checkout", "whop.checkout", "checkout_routes"]);

/**
 * The storage faults that an outage repeats for every buyer download. A copy that is missing or stale in R2 is not in this list: it is
 * reported each time until someone syncs it (ADR 0089).
 */
const STORAGE_AREA = "delivery-storage";
const STORAGE_OUTAGES: ReadonlySet<unknown> = new Set(["supabase_link_failed", "source_etag_unknown", "r2_unavailable", "r2_timeout"]);

interface TaggedEvent {
  tags?: Record<string, unknown>;
  extra?: Record<string, unknown>;
}

/**
 * Keeps the public checkout and download from sending one Sentry event per request (ultrareview finding 4, PR 206): each kind of fault
 * is sent at most once a minute per process, and the next one says how many were held back. The kind is the area, the reason, the
 * provider and the stored file, never the message, because a caller can vary the product reference in it. The file name comes from my
 * product rows, so a caller cannot add kinds. The console keeps a line for each fault that the fault reporter handles. Returns null for an event that must not be sent. Every other event passes unchanged.
 */
export function limitPublicReports<T extends TaggedEvent>(event: T, now: number = performance.now()): T | null {
  const tags = event.tags ?? {};
  const storageOutage = tags.area === STORAGE_AREA && STORAGE_OUTAGES.has(tags.path);
  if (tags.surface !== "checkout_route" && !CHECKOUT_AREAS.has(tags.area) && !storageOutage) return event;
  const kind = [tags.area ?? tags.surface, tags.path ?? tags.reason ?? "unknown", tags.provider ?? "", storageOutage ? event.extra?.file ?? "" : ""].join(":");
  const slot = takeReportSlot(`public:${kind}`, now);
  if (!slot.report) return null;
  return slot.suppressed === 0 ? event : { ...event, extra: { ...event.extra, held_back_since_last_report: slot.suppressed } };
}
