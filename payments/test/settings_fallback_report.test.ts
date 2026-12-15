import { describe, expect, it, vi } from "vitest";

vi.mock("../src/fault_reporter", () => ({ reportPaymentFault: vi.fn() }));

import { reportPaymentFault } from "../src/fault_reporter";
import { loadAdminSection, loadBrandingSection, loadEndpointsSection, loadStorefrontSection } from "../src/settings_registry";

// cubic P2 (PR 170): a refused global.json value used to stop at console.error. It now reaches Sentry, once per refused section,
// as an error-level fallback_in_effect report tagged with its source file (PR 171's registry fault model).
describe("settings registry: a refused global.json value is reported, not only logged", () => {
  it("an invalid storefront value sends one error-level fallback_in_effect report", () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.mocked(reportPaymentFault).mockClear();
    expect(loadStorefrontSection({ browse_books_enabled: "true" }).browse_books_enabled).toBe(false);
    const calls = vi.mocked(reportPaymentFault).mock.calls.filter(([, ctx]) => ctx?.tags?.path === "fallback_in_effect");
    expect(calls).toHaveLength(1);
    expect(calls[0][1]).toMatchObject({ area: "settings_registry.providers", level: "error", tags: { file: "global.json" } });
    err.mockRestore();
  });

  it("a valid storefront section sends nothing", () => {
    vi.mocked(reportPaymentFault).mockClear();
    loadStorefrontSection({ browse_books_enabled: true });
    expect(vi.mocked(reportPaymentFault)).not.toHaveBeenCalled();
  });

  // cubic P2 (PR 175): isHttpsUrl no longer reports, so a malformed https:// value is one event (faultFallback), not two.
  it("a malformed https:// storefront URL sends exactly one report", () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.mocked(reportPaymentFault).mockClear();
    loadStorefrontSection({ b2c_landing_url: "https://[not-a-host" });
    expect(vi.mocked(reportPaymentFault)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(reportPaymentFault).mock.calls[0][1]).toMatchObject({ tags: { path: "fallback_in_effect" } });
    err.mockRestore();
  });

  it("a malformed https:// branding URL sends exactly one report", () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.mocked(reportPaymentFault).mockClear();
    const out = loadBrandingSection({ logo_url: "https://[not-a-host", colors: { accent: "red" } });
    expect(out.logo_url).toBe(loadBrandingSection({}).logo_url);
    // One event naming both refused keys: the report runs after every value is checked.
    expect(vi.mocked(reportPaymentFault)).toHaveBeenCalledTimes(1);
    const msg = (vi.mocked(reportPaymentFault).mock.calls[0][0] as Error).message;
    expect(msg).toContain("logo_url");
    expect(msg).toContain("colors.accent");
    err.mockRestore();
  });

  it("a refused OpenRouter endpoint is reported once and falls back to its default", () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.mocked(reportPaymentFault).mockClear();
    const out = loadEndpointsSection({ openrouter_chat: "https://[not-a-host" });
    expect(out.openrouter_chat).toBe(loadEndpointsSection({}).openrouter_chat);
    expect(vi.mocked(reportPaymentFault)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(reportPaymentFault).mock.calls[0][0]).toMatchObject({ message: expect.stringContaining("openrouter_chat") });
    err.mockRestore();
  });

  // cubic P3 (PR 175): an admin value refused from its env var is tagged with that env var, not with global.json.
  it("an invalid ADMIN_AUDIT_LOG_PAGE_SIZE is reported against the env var, not global.json", () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.stubEnv("ADMIN_AUDIT_LOG_PAGE_SIZE", "abc");
    vi.stubEnv("ADMIN_USER_IDS", "not-a-uuid");
    vi.mocked(reportPaymentFault).mockClear();
    loadAdminSection({});
    expect(vi.mocked(reportPaymentFault)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(reportPaymentFault).mock.calls[0][1]).toMatchObject({ tags: { file: "env ADMIN_USER_IDS, ADMIN_AUDIT_LOG_PAGE_SIZE" } });
    expect((vi.mocked(reportPaymentFault).mock.calls[0][0] as Error).message).not.toContain("looked in");
    vi.unstubAllEnvs();
    err.mockRestore();
  });

  it("an invalid admin value from global.json keeps the global.json tag", () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.stubEnv("ADMIN_AUDIT_LOG_PAGE_SIZE", undefined);
    vi.stubEnv("ADMIN_USER_IDS", undefined);
    vi.mocked(reportPaymentFault).mockClear();
    loadAdminSection({ audit_log_page_size: -1 });
    expect(vi.mocked(reportPaymentFault)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(reportPaymentFault).mock.calls[0][1]).toMatchObject({ tags: { file: "global.json" } });
    vi.unstubAllEnvs();
    err.mockRestore();
  });
});
