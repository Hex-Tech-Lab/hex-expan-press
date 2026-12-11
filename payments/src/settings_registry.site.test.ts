// Sibling test for the public site origin (H3). The origin is read from the settings registry only. A missing or malformed
// value is never replaced by a literal at the call site: siteOrigin() reports it and throws SiteOriginUnconfiguredError.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("./fault_reporter.ts", () => ({ reportPaymentFault: vi.fn() }));

import { DEFAULT_GLOBAL, GLOBAL, SiteOriginUnconfiguredError, isBareHttpsOrigin, siteOrigin, loadSiteSection } from "./settings_registry.ts";
import { reportPaymentFault } from "./fault_reporter.ts";

describe("isBareHttpsOrigin", () => {
  it.each(["https://expanpress.com", "https://www.expanpress.com"])("accepts the bare https origin %s", (value) => {
    expect(isBareHttpsOrigin(value)).toBe(true);
  });

  it.each([
    ["http://expanpress.com", "plain http"],
    ["https://expanpress.com/", "trailing slash"],
    ["https://expanpress.com/books", "path"],
    ["https://expanpress.com?x=1", "query"],
    ["https://user:pw@expanpress.com", "userinfo"],
    ["not a url", "not a URL"],
    ["", "empty"],
    [42, "not a string"],
    [undefined, "missing"],
  ] as Array<[unknown, string]>)("refuses %s (%s)", (value: unknown) => {
    expect(isBareHttpsOrigin(value)).toBe(false);
  });
});

describe("site origin in the settings registry", () => {
  it("the registry default is a bare https origin", () => {
    expect(isBareHttpsOrigin(DEFAULT_GLOBAL.site.origin)).toBe(true);
  });

  it("siteOrigin() returns the registry value", () => {
    expect(siteOrigin()).toBe(GLOBAL.site.origin);
  });

  it("an invalid override falls back to the reviewed default instead of being used", () => {
    expect(loadSiteSection({ origin: "http://insecure.example.com" })).toEqual(DEFAULT_GLOBAL.site);
    expect(loadSiteSection({ origin: "https://ok.example.com/path" })).toEqual(DEFAULT_GLOBAL.site);
  });

  it("a valid override is used", () => {
    expect(loadSiteSection({ origin: "https://staging.example.com" })).toEqual({ origin: "https://staging.example.com" });
  });
});

describe("siteOrigin() fails loudly when the registry value is missing or malformed", () => {
  const original = GLOBAL.site;

  beforeEach(() => {
    vi.mocked(reportPaymentFault).mockClear();
  });
  afterEach(() => {
    GLOBAL.site = original;
  });

  it.each([
    ["missing", undefined],
    ["malformed", { origin: "http://insecure.example.com" }],
  ])("a %s site origin is reported to Sentry and throws the named error", (_label, site) => {
    GLOBAL.site = site as unknown as typeof original;
    expect(() => siteOrigin()).toThrow(SiteOriginUnconfiguredError);
    expect(reportPaymentFault).toHaveBeenCalledWith(
      expect.any(SiteOriginUnconfiguredError),
      expect.objectContaining({ tags: expect.objectContaining({ path: "site_origin_unconfigured" }) }),
    );
  });

  it("the error carries its name", () => {
    GLOBAL.site = undefined as unknown as typeof original;
    try {
      siteOrigin();
      throw new Error("expected siteOrigin() to throw");
    } catch (err) {
      expect((err as Error).name).toBe("SiteOriginUnconfiguredError");
    }
  });
});
