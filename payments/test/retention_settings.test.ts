import { existsSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GLOBAL, loadGlobalFrom, loadRetentionSection, retentionPurgeUrl } from "../src/settings_registry.ts";

describe("retention settings loader (GLOBAL.retention)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("uses the registry defaults when the section is absent", () => {
    const r = loadRetentionSection(undefined);
    expect(r.buyer_contact_days).toBe(1_095);
    expect(r.deletion_hold_days).toBe(365);
    expect(r.purge_cron).toBe("0 1 * * *");
    expect(r.purge_schedule_id).toBe("retention-purge-buyer-data");
    expect(r.qstash_url).toBe("https://qstash.upstash.io");
    expect(GLOBAL.retention.buyer_contact_days).toBe(1_095);
  });

  it("keeps valid overrides and trims string settings", () => {
    const r = loadRetentionSection({
      buyer_contact_days: 730,
      deletion_hold_days: 180,
      purge_cron: " 0 2 * * * ",
      purge_schedule_id: " custom-schedule ",
      qstash_url: " https://qstash-us-east-1.upstash.io ",
    });
    expect(r.buyer_contact_days).toBe(730);
    expect(r.deletion_hold_days).toBe(180);
    expect(r.purge_cron).toBe("0 2 * * *");
    expect(r.qstash_url).toBe("https://qstash-us-east-1.upstash.io");
    expect(r.purge_schedule_id).toBe("custom-schedule");
  });

  it.each([0, -5, 36_501, 2_147_483_648, 365.5, "365", null, NaN, Infinity])(
    "rejects invalid day counts (%s), warns via console.error, and falls back to the defaults",
    (bad) => {
      const err = vi.spyOn(console, "error").mockImplementation(() => undefined);
      const r = loadRetentionSection({ buyer_contact_days: bad as number, deletion_hold_days: bad as number });
      expect(r).toMatchObject({ buyer_contact_days: 1_095, deletion_hold_days: 365 });
      expect(err).toHaveBeenCalledWith(expect.stringContaining("buyer_contact_days, deletion_hold_days"));
    },
  );

  it("a hold longer than the address is kept is reported, and ends with the address", () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(loadRetentionSection({ buyer_contact_days: 180 })).toMatchObject({ buyer_contact_days: 180, deletion_hold_days: 180 });
    expect(err).toHaveBeenCalledWith(expect.stringContaining("deletion_hold_days"));
  });

  it("accepts the largest window", () => {
    expect(loadRetentionSection({ buyer_contact_days: 36_500 }).buyer_contact_days).toBe(36_500);
  });

  it.each(["0 1 * *", "0 1 * * * *", "daily", "0 1 * * $"])("rejects a purge_cron that is not five cron fields (%s)", (bad) => {
    const err = vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(loadRetentionSection({ purge_cron: bad }).purge_cron).toBe("0 1 * * *");
    expect(err).toHaveBeenCalledWith(expect.stringContaining("purge_cron"));
  });

  it.each(["*/15 0-6 1,15 * MON-FRI", "CRON_TZ=Africa/Cairo 0 3 * * *"])("accepts a valid purge_cron (%s)", (good) => {
    expect(loadRetentionSection({ purge_cron: good }).purge_cron).toBe(good);
  });

  it("rejects blank or malformed purge_cron and purge_schedule_id", () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const r = loadRetentionSection({
      purge_cron: "   ",
      purge_schedule_id: "",
    });
    expect(r.purge_cron).toBe("0 1 * * *");
    expect(r.purge_schedule_id).toBe("retention-purge-buyer-data");
    expect(err).toHaveBeenCalledWith(expect.stringContaining("purge_cron"));
    expect(err).toHaveBeenCalledWith(expect.stringContaining("purge_schedule_id"));
  });

  it.each(["http://127.0.0.1:8080", "http://qstash.upstash.io", "https://qstash.upstash.io.evil.test", "https://qstash.upstash.io/v2", 1])(
    "rejects a qstash_url that is not a hosted QStash origin (%s)",
    (bad) => {
      const err = vi.spyOn(console, "error").mockImplementation(() => undefined);
      expect(loadRetentionSection({ qstash_url: bad }).qstash_url).toBe("https://qstash.upstash.io");
      expect(err).toHaveBeenCalledWith(expect.stringContaining("qstash_url"));
    },
  );

  it("keeps the purge address on the one route that exists, whatever the settings say", () => {
    expect(retentionPurgeUrl()).toBe(`${GLOBAL.delivery.download_origin}/api/privacy/retention-purge`);
    expect(loadRetentionSection({ purge_path: "/elsewhere" })).not.toHaveProperty("purge_path");
    expect(existsSync(new URL("../../web/app/api/privacy/retention-purge/route.ts", import.meta.url))).toBe(true);
  });

  it.each([undefined, "", "not an address", "https://expanpress.com"])("a sandbox site with the address %j never gets the live site's purge", (origin) => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.stubEnv("SUPABASE_URL", "https://testref00000000000000.supabase.co");
    vi.stubEnv("PAYMENTS_SANDBOX_DATABASE_REF", "testref00000000000000");
    vi.stubEnv("DELIVERY_DOWNLOAD_ORIGIN", origin);
    try {
      expect(() => retentionPurgeUrl()).toThrow("no address of its own");
      vi.stubEnv("DELIVERY_DOWNLOAD_ORIGIN", "https://test.example.org");
      expect(retentionPurgeUrl()).toBe("https://test.example.org/api/privacy/retention-purge");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each(["a b", "a/b", "a?x=1", "a#b", "../x", ".", "..", "a".repeat(121)])("rejects a schedule name that does not fit into an address (%s)", (bad) => {
    const err = vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(loadRetentionSection({ purge_schedule_id: bad }).purge_schedule_id).toBe("retention-purge-buyer-data");
    expect(err).toHaveBeenCalledWith(expect.stringContaining("purge_schedule_id"));
  });

  it("warns and falls back when the retention section is not a plain object", () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const r = loadRetentionSection("bad" as unknown as Record<string, unknown>);
    expect(r.buyer_contact_days).toBe(1_095);
    expect(err).toHaveBeenCalledWith(expect.stringContaining("retention"));
  });

  it("wires loadRetentionSection into loadGlobalFrom and validates invalid values", () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(loadGlobalFrom({ retention: { buyer_contact_days: 500 } }).retention.buyer_contact_days).toBe(500);
    expect(loadGlobalFrom({ retention: { buyer_contact_days: -1 } }).retention.buyer_contact_days).toBe(1_095);
    expect(err).toHaveBeenCalledWith(expect.stringContaining("buyer_contact_days"));
  });
});
