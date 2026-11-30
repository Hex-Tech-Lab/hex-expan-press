import { describe, it, expect, vi, afterEach } from "vitest";
import { loadRetentionSection } from "../src/settings_registry.ts";

describe("retention settings loader", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("uses the defaults when the section is absent", () => {
    const r = loadRetentionSection(undefined);
    expect(r.buyer_contact_days).toBe(1095);
    expect(r.erasure_requests_open).toBe(false);
    expect(r.display_timezone).toBe("Africa/Cairo");
  });

  it("keeps a valid display zone and a valid override", () => {
    const r = loadRetentionSection({ display_timezone: "Europe/London", buyer_contact_days: 730 });
    expect(r.display_timezone).toBe("Europe/London");
    expect(r.buyer_contact_days).toBe(730);
  });

  it("an invalid IANA zone is named on stderr and the default applies (it does not throw later, at notice time)", () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const r = loadRetentionSection({ display_timezone: "Not/AZone" });
    expect(r.display_timezone).toBe("Africa/Cairo");
    expect(err).toHaveBeenCalledWith(expect.stringContaining("Not/AZone"));
  });

  it("a non-positive integer is named on stderr and the default applies", () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const r = loadRetentionSection({ buyer_contact_days: -5 });
    expect(r.buyer_contact_days).toBe(1095);
    expect(err).toHaveBeenCalledWith(expect.stringContaining("retention.buyer_contact_days"));
  });
});
