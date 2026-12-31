import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const q = vi.hoisted(() => ({ list: vi.fn(), create: vi.fn(), publishJSON: vi.fn() }));
vi.mock("@upstash/qstash", () => ({ Client: class { schedules = { list: q.list, create: q.create }; publishJSON = q.publishJSON; } }));

import { ESIGN_CONFIG } from "../../../src/config/esign.ts";
import { runCli } from "../register-esign-reconcile-schedule.ts";

const ORIGIN = "https://site.example.test";
const DESTINATION = `${ORIGIN}/api/esign/reconcile`;

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv("QSTASH_TOKEN", "token");
  vi.stubEnv("NEXT_PUBLIC_SITE_ORIGIN", ORIGIN);
  q.list.mockResolvedValue([]);
  q.publishJSON.mockResolvedValue({ messageId: "msg_1" });
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("register-esign-reconcile-schedule", () => {
  it("changes nothing in a dry run", async () => {
    expect(await runCli([])).toBe(0);
    expect(q.create).not.toHaveBeenCalled();
    expect(q.publishJSON).not.toHaveBeenCalled();
  });

  it("creates the daily check with the settings' id and time, then sends one test delivery", async () => {
    expect(await runCli(["--apply", "--origin", ORIGIN])).toBe(0);
    expect(q.create).toHaveBeenCalledExactlyOnceWith({ destination: DESTINATION, cron: ESIGN_CONFIG.reconcile_cron, scheduleId: `${ESIGN_CONFIG.reconcile_schedule_id}-test` });
    expect(q.publishJSON).toHaveBeenCalledExactlyOnceWith({ url: DESTINATION, body: {} });
  });

  it.each([
    ["https://expanpress.com", ESIGN_CONFIG.reconcile_schedule_id],
    ["https://www.expanpress.com", ESIGN_CONFIG.reconcile_schedule_id],
    ["https://expanpress.com.", ESIGN_CONFIG.reconcile_schedule_id],
    ["https://expanpress.com:8443", `${ESIGN_CONFIG.reconcile_schedule_id}-test`],
    ["https://test.expanpress.com", `${ESIGN_CONFIG.reconcile_schedule_id}-test`],
    ["https://hex-pay-sandbox.vercel.app", `${ESIGN_CONFIG.reconcile_schedule_id}-test`],
  ])("the name follows the site: %s", async (site, scheduleId) => {
    vi.stubEnv("NEXT_PUBLIC_SITE_ORIGIN", site);
    expect(await runCli(["--apply", "--origin", site])).toBe(0);
    expect(q.create).toHaveBeenCalledExactlyOnceWith({ destination: `${site}/api/esign/reconcile`, cron: ESIGN_CONFIG.reconcile_cron, scheduleId });
  });

  it("TEST registers its own schedule while LIVE's stands in the same account", async () => {
    q.list.mockResolvedValue([{ scheduleId: ESIGN_CONFIG.reconcile_schedule_id, destination: "https://expanpress.com/api/esign/reconcile", cron: ESIGN_CONFIG.reconcile_cron, method: "POST", isPaused: false }]);
    expect(await runCli(["--apply", "--origin", ORIGIN])).toBe(0);
    expect(q.create).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["another site", ["--apply", "--origin", "https://other.example.test"], ORIGIN],
    ["an apply without a site", ["--apply"], ORIGIN],
    ["an unknown site address", [], ""],
    ["a site without https", ["--apply", "--origin", "http://site.example.test"], "http://site.example.test"],
  ] as const)("refuses %s before QStash is asked", async (_name, argv, origin) => {
    vi.stubEnv("NEXT_PUBLIC_SITE_ORIGIN", origin);
    expect(await runCli(argv)).toBe(1);
    expect(q.list).not.toHaveBeenCalled();
    expect(vi.mocked(console.error).mock.calls.join()).toMatch(/not the configured site|go together|is not https|NEXT_PUBLIC_SITE_ORIGIN is not set/);
  });
});
