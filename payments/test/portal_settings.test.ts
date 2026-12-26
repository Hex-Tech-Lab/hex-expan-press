import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_GLOBAL, loadGlobalFrom, loadPortalSection } from "../src/settings_registry.ts";

const defaults = DEFAULT_GLOBAL.portal;

describe("creator portal settings (GLOBAL.portal)", () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it("uses the defaults, silently, when the section is absent", () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(loadPortalSection(undefined)).toEqual(defaults);
    expect(err).not.toHaveBeenCalled();
  });

  it.each([
    ["release_link_seconds", 60, 86_400],
    ["release_file_timeout_ms", 1_000, 60_000],
    ["max_products_per_creator", 1, 500],
  ] as const)("%s is a whole number from %i to %i; anything else is reported and falls back", (key, min, max) => {
    const err = vi.spyOn(console, "error").mockImplementation(() => undefined);
    for (const good of [min, max]) expect(loadPortalSection({ [key]: good })).toEqual({ ...defaults, [key]: good });
    expect(err).not.toHaveBeenCalled();
    for (const bad of [min - 1, max + 1, min + 0.5, String(min), null, NaN, Infinity]) {
      err.mockClear();
      expect(loadPortalSection({ [key]: bad })).toEqual(defaults);
      expect(err).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(key));
    }
  });

  it("the settings file goes through the same check", () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(loadGlobalFrom({ portal: { max_products_per_creator: 0 } }).portal).toEqual(defaults);
    expect(err).toHaveBeenCalledWith(expect.stringContaining("max_products_per_creator"));
  });
});
