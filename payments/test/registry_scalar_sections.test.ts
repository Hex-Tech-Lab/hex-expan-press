import { afterEach, describe, expect, it, vi } from "vitest";

import {
  DEFAULT_GLOBAL,
  loadBookPreviewSection,
  loadBrandingSection,
  loadDeliverySection,
  loadEmailSection,
  loadPaymentsSection,
  loadStorefrontSection,
  loadUsageWatchSection,
  type GlobalSettings,
} from "../src/settings_registry";

// A present section that is not a JSON object (a string, number, boolean or array, for example in global.json) must fall back
// to its defaults and be reported, not throw from the `in` operator and not fail silently.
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
];

const SCALARS: Array<[string, unknown]> = [
  ["a string", "bad"],
  ["a number", 7],
  ["a boolean", true],
  ["an array", [1, 2]],
];

describe.each(LOADERS)("%s", (_name, load, section) => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each(SCALARS)("returns the defaults for %s and reports it", (_label, value) => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(load(value)).toEqual(DEFAULT_GLOBAL[section]);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining(`section ${section} is not an object`));
  });

  it("returns the defaults for an absent section without reporting it", () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(load(undefined)).toEqual(DEFAULT_GLOBAL[section]);
    expect(errorSpy).not.toHaveBeenCalled();
  });
});
