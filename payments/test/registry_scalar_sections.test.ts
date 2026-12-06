import { afterEach, describe, expect, it, vi } from "vitest";

import {
  DEFAULT_GLOBAL,
  loadAdminSection,
  loadBookPreviewSection,
  loadBrandingSection,
  loadDeliverySection,
  loadEmailAddressSection,
  loadEmailSection,
  loadLandingSection,
  loadPaymentsSection,
  loadStorefrontSection,
  loadUsageWatchSection,
  type GlobalSettings,
} from "../src/settings_registry";

// A present section that is not a JSON object (a string, number, boolean or array, for example in global.json) must fall back
// to its defaults and be reported, not throw from the `in` operator and not fail silently. An absent section (undefined or null)
// falls back silently, as before.
type Loader = (raw: unknown) => unknown;
type SectionKey = keyof GlobalSettings;

const LOADERS: Array<[string, Loader, SectionKey]> = [
  ["loadPaymentsSection", loadPaymentsSection as Loader, "payments"],
  ["loadStorefrontSection", loadStorefrontSection as Loader, "storefront"],
  ["loadBrandingSection", loadBrandingSection as Loader, "branding"],
  ["loadUsageWatchSection", loadUsageWatchSection as Loader, "usage_watch"],
  ["loadDeliverySection", loadDeliverySection as Loader, "delivery"],
  ["loadBookPreviewSection", loadBookPreviewSection as Loader, "book_preview"],
  ["loadEmailSection", loadEmailSection as Loader, "email"],
  ["loadAdminSection", loadAdminSection as Loader, "admin"],
  ["loadLandingSection", loadLandingSection as Loader, "landing"],
  ["loadEmailAddressSection", loadEmailAddressSection as Loader, "email_address"],
];

const SCALARS: Array<[string, unknown]> = [
  ["a string", "bad"],
  ["a number", 7],
  ["a boolean", true],
  ["an array", [1, 2]],
  ["an empty string", ""],
  ["zero", 0],
  ["false", false],
];

const ABSENT: Array<[string, unknown]> = [
  ["undefined", undefined],
  ["null", null],
];

afterEach(() => {
  vi.restoreAllMocks();
});

describe.each(LOADERS)("%s", (_name, load, section) => {
  it.each(SCALARS)("returns the defaults for %s and reports it", (_label, value) => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(load(value)).toEqual(DEFAULT_GLOBAL[section]);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining(`section ${section} is not an object`));
  });

  it.each(ABSENT)("returns the defaults for an absent section (%s) without reporting it", (_label, value) => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(load(value)).toEqual(DEFAULT_GLOBAL[section]);
    expect(errorSpy).not.toHaveBeenCalled();
  });
});

describe("paddle.overlay inside the payments section", () => {
  it("a scalar paddle.overlay falls back to its default and is reported", () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const out = loadPaymentsSection({ paddle: { overlay: "bad" } } as unknown as Record<string, unknown>);
    expect(out.paddle.overlay).toEqual(DEFAULT_GLOBAL.payments.paddle.overlay);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining("section paddle.overlay is not an object"));
  });
});
