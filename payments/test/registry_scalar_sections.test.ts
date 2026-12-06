import { describe, expect, it } from "vitest";

import { DEFAULT_GLOBAL, loadPaymentsSection } from "../src/settings_registry";

// A scalar where a section object belongs (for example a JSON string or number in global.json) must fall back to the
// defaults, not throw from the `in` operator.
describe("registry loaders accept a scalar section without throwing", () => {
  it.each([
    ["a string", "bad"],
    ["a number", 7],
    ["an array", [1, 2]],
  ])("loadPaymentsSection returns the defaults for %s", (_label, value) => {
    const out = loadPaymentsSection(value as unknown as Record<string, unknown>);
    expect(out).toEqual(DEFAULT_GLOBAL.payments);
  });
});
