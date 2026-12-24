import { beforeEach, describe, expect, it } from "vitest";
import { limitCheckoutReports } from "../checkout-report-throttle";
import { resetDownloadReportThrottle } from "../download-faults";

interface Event {
  message: string;
  tags?: Record<string, unknown>;
  extra?: Record<string, unknown>;
}
const fault = (tags: Record<string, unknown>, extra?: Record<string, unknown>): Event => ({ message: "m", tags, extra });

describe("repeated checkout faults do not flood Sentry", () => {
  beforeEach(() => resetDownloadReportThrottle());

  it("sends one a minute of each kind, and the next one says how many were held back", () => {
    const refused = fault({ area: "billing.checkout", path: "split_unresolved" }, { a: 1 });
    expect(limitCheckoutReports(refused, 0)).toBe(refused);
    for (let i = 1; i <= 50; i += 1) expect(limitCheckoutReports(refused, i)).toBeNull();
    expect(limitCheckoutReports(refused, 60_000)).toEqual({ ...refused, extra: { a: 1, held_back_since_last_report: 50 } });
  });

  it("keeps kinds apart by reason, provider and source", () => {
    const kinds = [
      fault({ area: "billing.checkout", path: "a", provider: "whop" }),
      fault({ area: "billing.checkout", path: "a", provider: "paddle" }),
      fault({ area: "billing.checkout", path: "b", provider: "whop" }),
      fault({ area: "whop.checkout", path: "a", provider: "whop" }),
      fault({ surface: "checkout_route", reason: "a" }),
    ];
    for (const kind of kinds) expect(limitCheckoutReports(kind, 0)).toBe(kind);
  });

  it("limits a provider dropped from the checkout choice too", () => {
    const dropped = fault({ area: "checkout_routes", path: "dropped" });
    expect(limitCheckoutReports(dropped, 0)).toBe(dropped);
    expect(limitCheckoutReports(dropped, 1)).toBeNull();
  });

  it("never holds back an event from anywhere else", () => {
    const others: Event[] = [fault({ area: "billing.webhook", path: "x" }), fault({}), { message: "no tags" }];
    for (const event of others) {
      expect(limitCheckoutReports(event, 0)).toBe(event);
      expect(limitCheckoutReports(event, 1)).toBe(event);
    }
  });
});
