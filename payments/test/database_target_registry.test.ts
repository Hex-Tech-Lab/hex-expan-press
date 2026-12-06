import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DATABASE_TARGET_LIMITS, DEFAULT_GLOBAL, loadPaymentsSection } from "../src/settings_registry";

describe("payments.database_target registry section", () => {
  let errors: string[];

  beforeEach(() => {
    errors = [];
    vi.spyOn(console, "error").mockImplementation((msg: unknown) => {
      errors.push(String(msg));
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("returns the defaults silently when the section is omitted", () => {
    const out = loadPaymentsSection({});
    expect(out.database_target).toEqual(DEFAULT_GLOBAL.payments.database_target);
    expect(errors.filter((e) => e.includes("database_target"))).toHaveLength(0);
  });

  it("accepts a valid timeout inside the limits", () => {
    const out = loadPaymentsSection({ database_target: { health_timeout_ms: 1500 } });
    expect(out.database_target.health_timeout_ms).toBe(1500);
    expect(errors.filter((e) => e.includes("database_target"))).toHaveLength(0);
  });

  it.each([
    ["above the maximum", DATABASE_TARGET_LIMITS.health_timeout_ms.max + 1],
    ["below the minimum", DATABASE_TARGET_LIMITS.health_timeout_ms.min - 1],
    ["a non-integer", 1.5],
    ["the 32-bit overflow value", 2147483648],
  ])("falls back to the default and reports a timeout %s", (_label, value) => {
    const out = loadPaymentsSection({ database_target: { health_timeout_ms: value } });
    expect(out.database_target.health_timeout_ms).toBe(DEFAULT_GLOBAL.payments.database_target.health_timeout_ms);
    expect(errors.some((e) => e.includes("database_target.health_timeout_ms"))).toBe(true);
  });

  it.each([
    ["null", null],
    ["a string", "bad"],
    ["an array", [1, 2]],
  ])("reports a non-object section (%s) instead of silently using defaults", (_label, value) => {
    const out = loadPaymentsSection({ database_target: value });
    expect(out.database_target).toEqual(DEFAULT_GLOBAL.payments.database_target);
    expect(errors.some((e) => e.includes("database_target"))).toBe(true);
  });
});
