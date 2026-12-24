import { takeReportSlot } from "./download-faults";

/** The labels the checkout puts on its reports: the route's own surface tag, and the fault reporter's areas (checkout_routes: a provider dropped from the choice). */
const CHECKOUT_AREAS: ReadonlySet<unknown> = new Set(["billing.checkout", "whop.checkout", "checkout_routes"]);

interface TaggedEvent {
  tags?: Record<string, unknown>;
  extra?: Record<string, unknown>;
}

/**
 * Keeps a public checkout from sending one Sentry event per request (ultrareview finding 4, PR 206): each kind of checkout fault is
 * sent at most once a minute per process, and the next one says how many were held back. The kind is the area, the reason and the
 * provider, never the message, because a caller can vary the product reference in it. The console keeps a line for each fault that the
 * fault reporter handles. Returns null for an event that must not be sent. Every other event passes unchanged.
 */
export function limitCheckoutReports<T extends TaggedEvent>(event: T, now: number = performance.now()): T | null {
  const tags = event.tags ?? {};
  if (tags.surface !== "checkout_route" && !CHECKOUT_AREAS.has(tags.area)) return event;
  const kind = [tags.area ?? tags.surface, tags.path ?? tags.reason ?? "unknown", tags.provider ?? ""].join(":");
  const slot = takeReportSlot(`checkout:${kind}`, now);
  if (!slot.report) return null;
  return slot.suppressed === 0 ? event : { ...event, extra: { ...event.extra, held_back_since_last_report: slot.suppressed } };
}
