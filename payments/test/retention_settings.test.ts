import { afterEach, describe, expect, it, vi } from "vitest";
import { GLOBAL, loadGlobalFrom, loadRetentionSection } from "../src/settings_registry.ts";

describe("retention settings loader (GLOBAL.retention)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("uses the registry defaults when the section is absent", () => {
    const r = loadRetentionSection(undefined);
    expect(r.buyer_contact_days).toBe(365);
    expect(r.purge_cron).toBe("0 1 * * *");
    expect(r.purge_path).toBe("/api/privacy/retention-purge");
    expect(r.purge_schedule_id).toBe("retention-purge-buyer-data");
    expect(GLOBAL.retention.buyer_contact_days).toBe(365);
  });

  it("keeps valid overrides and trims string settings", () => {
    const r = loadRetentionSection({
      buyer_contact_days: 730,
      purge_cron: " 0 2 * * * ",
      purge_path: " /api/privacy/custom-purge ",
      purge_schedule_id: " custom-schedule ",
    });
    expect(r.buyer_contact_days).toBe(730);
    expect(r.purge_cron).toBe("0 2 * * *");
    expect(r.purge_path).toBe("/api/privacy/custom-purge");
    expect(r.purge_schedule_id).toBe("custom-schedule");
  });

  it.each([0, -5, 365.5, "365", null, NaN, Infinity])(
    "rejects invalid buyer_contact_days (%s), warns via console.error, and falls back to default",
    (bad) => {
      const err = vi.spyOn(console, "error").mockImplementation(() => undefined);
      const r = loadRetentionSection({ buyer_contact_days: bad as number });
      expect(r.buyer_contact_days).toBe(365);
      expect(err).toHaveBeenCalledWith(expect.stringContaining("buyer_contact_days"));
    },
  );

  it("rejects blank or malformed purge_path, purge_cron, and purge_schedule_id", () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const r = loadRetentionSection({
      purge_cron: "   ",
      purge_path: "no-leading-slash",
      purge_schedule_id: "",
    });
    expect(r.purge_cron).toBe("0 1 * * *");
    expect(r.purge_path).toBe("/api/privacy/retention-purge");
    expect(r.purge_schedule_id).toBe("retention-purge-buyer-data");
    expect(err).toHaveBeenCalledWith(expect.stringContaining("purge_cron"));
    expect(err).toHaveBeenCalledWith(expect.stringContaining("purge_path"));
    expect(err).toHaveBeenCalledWith(expect.stringContaining("purge_schedule_id"));
  });

  it("warns and falls back when the retention section is not a plain object", () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const r = loadRetentionSection("bad" as unknown as Record<string, unknown>);
    expect(r.buyer_contact_days).toBe(365);
    expect(err).toHaveBeenCalledWith(expect.stringContaining("retention"));
  });

  it("wires loadRetentionSection into loadGlobalFrom and validates invalid values", () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(loadGlobalFrom({ retention: { buyer_contact_days: 500 } }).retention.buyer_contact_days).toBe(500);
    expect(loadGlobalFrom({ retention: { buyer_contact_days: -1 } }).retention.buyer_contact_days).toBe(365);
    expect(err).toHaveBeenCalledWith(expect.stringContaining("buyer_contact_days"));
  });
});
