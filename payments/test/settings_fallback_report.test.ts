import { describe, expect, it, vi } from "vitest";

vi.mock("../src/fault_reporter", () => ({ reportPaymentFault: vi.fn() }));

import { reportPaymentFault } from "../src/fault_reporter";
import { loadStorefrontSection } from "../src/settings_registry";

// cubic P2 (PR 170): a refused global.json value used to stop at console.error. It now also reaches Sentry, once per refused section.
describe("settings registry: a refused global.json value is reported, not only logged", () => {
  it("an invalid storefront value sends one warning-level settings_fallback report", () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.mocked(reportPaymentFault).mockClear();
    expect(loadStorefrontSection({ browse_books_enabled: "true" }).browse_books_enabled).toBe(false);
    const calls = vi.mocked(reportPaymentFault).mock.calls.filter(([, ctx]) => ctx?.tags?.path === "settings_fallback");
    expect(calls).toHaveLength(1);
    expect(calls[0][1]).toMatchObject({ area: "settings_registry", level: "warning", tags: { file: "global.json" } });
    expect(err).toHaveBeenCalled();
    err.mockRestore();
  });

  it("a valid storefront section sends nothing", () => {
    vi.mocked(reportPaymentFault).mockClear();
    loadStorefrontSection({ browse_books_enabled: true });
    expect(vi.mocked(reportPaymentFault)).not.toHaveBeenCalled();
  });
});
