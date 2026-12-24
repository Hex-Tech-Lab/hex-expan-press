import { beforeEach, describe, expect, it } from "vitest";
import { claimUnknownRouteReport, resetUnknownRouteReportsForTest } from "../unknown_route_dedupe";

describe("junk routes cannot silence a provider's failing signatures", () => {
  beforeEach(() => resetUnknownRouteReportsForTest());

  it("a full route cap leaves the unauthenticated reports open, and each tag is still sent once", () => {
    for (let i = 0; i < 10; i += 1) claimUnknownRouteReport(`junk${i}`, 3);
    expect(claimUnknownRouteReport("junk99", 3)).toBe(false);
    expect(claimUnknownRouteReport("whop:401", 3, "unauth")).toBe(true);
    expect(claimUnknownRouteReport("whop:401", 3, "unauth")).toBe(false);
  });
});
