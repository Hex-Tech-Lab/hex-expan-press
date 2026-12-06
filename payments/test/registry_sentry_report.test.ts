import { beforeEach, describe, expect, it, vi } from "vitest";

// A registry fallback warning is logged to the console and also sent to Sentry (CLAUDE rule 11: nothing fails silently).
// The Sentry SDK (@sentry/core) is mocked here so the test sees the exact call the registry makes.
const { captureMessage } = vi.hoisted(() => ({ captureMessage: vi.fn() }));
vi.mock("@sentry/core", () => ({ captureMessage }));

import { DEFAULT_GLOBAL, loadEndpointsSection, loadStorefrontSection } from "../src/settings_registry";

describe("registry fallback warnings are sent to Sentry", () => {
  beforeEach(() => {
    captureMessage.mockClear();
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  it("a present invalid section sends one warning-level event with the file and the reason", () => {
    loadEndpointsSection("bad");
    expect(captureMessage).toHaveBeenCalledTimes(1);
    expect(captureMessage).toHaveBeenCalledWith(
      "settings-registry fallback",
      expect.objectContaining({
        level: "warning",
        tags: expect.objectContaining({ component: "settings-registry", file: "global.json" }),
        extra: expect.objectContaining({ reason: "invalid endpoints section (expected object)" }),
      }),
    );
  });

  it("an absent section sends nothing to Sentry", () => {
    loadEndpointsSection(undefined);
    expect(captureMessage).not.toHaveBeenCalled();
  });

  // Regression: a truthy scalar storefront section used to reach the `in` operator and throw a TypeError.
  it("a scalar storefront section falls back to its defaults, does not throw, and is reported", () => {
    const out = loadStorefrontSection("bad" as unknown as Record<string, unknown>);
    expect(out).toEqual(DEFAULT_GLOBAL.storefront);
    expect(captureMessage).toHaveBeenCalledWith(
      "settings-registry fallback",
      expect.objectContaining({ extra: expect.objectContaining({ reason: "invalid storefront section (expected object)" }) }),
    );
  });
});
