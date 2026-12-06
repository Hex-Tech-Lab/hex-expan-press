import { beforeEach, describe, expect, it, vi } from "vitest";

// A registry fallback warning is logged to the console and also sent to Sentry (CLAUDE rule 11: nothing fails silently).
// The Sentry SDK (@sentry/core) is mocked here so the test sees the exact call the registry makes.
const { captureMessage } = vi.hoisted(() => ({ captureMessage: vi.fn() }));
vi.mock("@sentry/core", () => ({ captureMessage }));

import {
  DEFAULT_GLOBAL,
  loadBookPreviewSection,
  loadBrandingSection,
  loadDeliverySection,
  loadEmailAddressSection,
  loadEndpointsSection,
  loadPaymentsSection,
  loadStorefrontSection,
  loadUsageWatchSection,
} from "../src/settings_registry";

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

  it("an array section is reported and falls back to its defaults", () => {
    const out = loadBrandingSection([1, 2] as unknown as Record<string, unknown>);
    expect(out).toEqual(loadBrandingSection({}));
    expect(captureMessage).toHaveBeenCalledWith(
      "settings-registry fallback",
      expect.objectContaining({ extra: expect.objectContaining({ reason: "invalid branding section (expected object)" }) }),
    );
  });

  it("a null section is absent: defaults and no Sentry event", () => {
    const out = loadBrandingSection(null as unknown as Record<string, unknown>);
    expect(out).toEqual(DEFAULT_GLOBAL.branding);
    expect(captureMessage).not.toHaveBeenCalled();
  });

  it("an absent section sends nothing to Sentry", () => {
    loadEndpointsSection(undefined);
    expect(captureMessage).not.toHaveBeenCalled();
  });

  // Regression: a truthy scalar section used to reach the `in` operator and throw a TypeError. Each loader must fall back to
  // its defaults, not throw, and report the problem.
  it.each([
    ["payments", () => loadPaymentsSection("bad" as unknown as Record<string, unknown>), DEFAULT_GLOBAL.payments],
    ["branding", () => loadBrandingSection("bad" as unknown as Record<string, unknown>), DEFAULT_GLOBAL.branding],
    ["usage_watch", () => loadUsageWatchSection("bad" as unknown as Record<string, unknown>), DEFAULT_GLOBAL.usage_watch],
    ["delivery", () => loadDeliverySection("bad" as unknown as Record<string, unknown>), DEFAULT_GLOBAL.delivery],
    ["email_address", () => loadEmailAddressSection("bad" as unknown as Record<string, unknown>), DEFAULT_GLOBAL.email_address],
    ["book_preview", () => loadBookPreviewSection("bad" as unknown as Record<string, unknown>), DEFAULT_GLOBAL.book_preview],
    ["paddle.overlay", () => loadPaymentsSection({ paddle: { overlay: "bad" } } as unknown as Record<string, unknown>).paddle.overlay, DEFAULT_GLOBAL.payments.paddle.overlay],
  ])("a scalar %s section falls back to its defaults without throwing, and is reported", (section, load, defaults) => {
    const out = load();
    expect(out).toEqual(defaults);
    expect(captureMessage).toHaveBeenCalledWith(
      "settings-registry fallback",
      expect.objectContaining({ extra: expect.objectContaining({ reason: expect.stringContaining(section) }) }),
    );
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
