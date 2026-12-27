import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_GLOBAL, loadGlobalFrom, loadWatermarkSection, WATERMARK_LIMITS } from "../src/settings_registry.ts";

let said: string;
beforeEach(() => {
  said = "";
  for (const level of ["warn", "error"] as const) vi.spyOn(console, level).mockImplementation((...args: unknown[]) => void (said += args.join(" ")));
});
afterEach(() => vi.restoreAllMocks());

describe("watermark settings", () => {
  it("are off in the committed values, and stay so without a section", () => {
    expect(DEFAULT_GLOBAL.watermark.enabled).toBe(false);
    expect(loadWatermarkSection(undefined)).toEqual(DEFAULT_GLOBAL.watermark);
    expect(said).toBe("");
  });

  it("are read from the settings of a site", () => {
    const watermark = {
      enabled: true,
      placement_count: 5,
      max_source_mb: 40,
      key_version: 2,
      job_budget_ms: 60_000,
      job_retries: 3,
      queue_publish_timeout_ms: 2_000,
      pending_alert_minutes: 30,
      file_retention_days: 400, row_retention_days: 800,
    };
    expect(loadGlobalFrom({ watermark }).watermark).toEqual(watermark);
    expect(said).not.toContain("watermark");
  });

  it.each([[{}], [{ enabled: "true" }], [{ enabled: 1, placement_count: 4 }]])("report a section that does not say on or off: %j", (raw) => {
    expect(loadWatermarkSection(raw).enabled).toBe(false);
    expect(said).toContain("invalid watermark values for enabled");
  });

  it.each(["on", [], 1])("report a section that is not an object: %j", (raw) => {
    expect(loadWatermarkSection(raw)).toEqual(DEFAULT_GLOBAL.watermark);
    expect(said).toContain("section watermark is not an object");
  });

  it.each(Object.keys(WATERMARK_LIMITS) as (keyof typeof WATERMARK_LIMITS)[])("keep %s inside its bounds", (key) => {
    const { min, max } = WATERMARK_LIMITS[key];
    for (const value of [min, max]) expect(loadWatermarkSection({ enabled: true, [key]: value })[key]).toBe(value);
    expect(said).toBe("");
    for (const value of [min - 1, max + 1, min + 0.5, String(min), null]) {
      said = "";
      expect(loadWatermarkSection({ enabled: true, [key]: value })).toEqual({ ...DEFAULT_GLOBAL.watermark, enabled: true });
      expect(said).toContain(`invalid watermark values for ${key}`);
    }
  });
});
