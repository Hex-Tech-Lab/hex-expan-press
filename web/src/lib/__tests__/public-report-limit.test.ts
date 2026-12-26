import { beforeEach, describe, expect, it } from "vitest";
import { limitPublicReports } from "../public-report-limit";
import { resetDownloadReportThrottle } from "../download-faults";

interface Event {
  message: string;
  tags?: Record<string, unknown>;
  extra?: Record<string, unknown>;
}
const fault = (tags: Record<string, unknown>, extra?: Record<string, unknown>): Event => ({ message: "m", tags, extra });

describe("repeated checkout and download faults do not flood Sentry", () => {
  beforeEach(() => resetDownloadReportThrottle());

  it("sends one a minute of each kind, and the next one says how many were held back", () => {
    const refused = fault({ area: "billing.checkout", path: "split_unresolved" }, { a: 1 });
    expect(limitPublicReports(refused, 0)).toBe(refused);
    for (let i = 1; i <= 50; i += 1) expect(limitPublicReports(refused, i)).toBeNull();
    expect(limitPublicReports(refused, 60_000)).toEqual({ ...refused, extra: { a: 1, held_back_since_last_report: 50 } });
  });

  it("keeps kinds apart by reason, provider and source", () => {
    const kinds = [
      fault({ area: "billing.checkout", path: "a", provider: "whop" }),
      fault({ area: "billing.checkout", path: "a", provider: "paddle" }),
      fault({ area: "billing.checkout", path: "b", provider: "whop" }),
      fault({ area: "whop.checkout", path: "a", provider: "whop" }),
      fault({ surface: "checkout_route", reason: "a" }),
    ];
    for (const kind of kinds) expect(limitPublicReports(kind, 0)).toBe(kind);
  });

  it("limits a provider dropped from the checkout choice too", () => {
    const dropped = fault({ area: "checkout_routes", path: "dropped" });
    expect(limitPublicReports(dropped, 0)).toBe(dropped);
    expect(limitPublicReports(dropped, 1)).toBeNull();
  });

  it.each(["supabase_link_failed", "source_etag_unknown", "r2_unavailable", "r2_timeout"])("limits a storage outage (%s) for each file", (path) => {
    const first = fault({ area: "delivery-storage", path }, { file: "a.pdf" });
    expect(limitPublicReports(first, 0)).toBe(first);
    expect(limitPublicReports(first, 1)).toBeNull();
    const other = fault({ area: "delivery-storage", path }, { file: "b.pdf" });
    expect(limitPublicReports(other, 1)).toBe(other);
    expect(limitPublicReports(first, 60_000)?.extra).toEqual({ file: "a.pdf", held_back_since_last_report: 1 });
  });

  it.each(["r2_copy_missing", "r2_copy_stale", "r2_copy_unmarked", "r2_not_configured"])("always reports %s (ADR 0089)", (path) => {
    const event = fault({ area: "delivery-storage", path }, { file: "a.pdf" });
    expect(limitPublicReports(event, 0)).toBe(event);
    expect(limitPublicReports(event, 1)).toBe(event);
  });

  it("never holds back an event from anywhere else", () => {
    const others: Event[] = [fault({ area: "billing.webhook", path: "x" }), fault({}), { message: "no tags" }];
    for (const event of others) {
      expect(limitPublicReports(event, 0)).toBe(event);
      expect(limitPublicReports(event, 1)).toBe(event);
    }
  });
});
