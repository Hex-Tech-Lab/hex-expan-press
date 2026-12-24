import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const q = vi.hoisted(() => ({ config: vi.fn(), list: vi.fn(), create: vi.fn(), publishJSON: vi.fn() }));
vi.mock("@upstash/qstash", () => ({
  Client: class {
    schedules = { list: q.list, create: q.create };
    publishJSON = q.publishJSON;
    constructor(config: unknown) {
      q.config(config);
    }
  },
}));

import { GLOBAL, retentionPurgeUrl } from "../../../payments/src/settings_registry.ts";
import { registerRetentionSchedule } from "../register-retention-schedule.ts";

const registered = {
  scheduleId: GLOBAL.retention.purge_schedule_id,
  destination: retentionPurgeUrl(),
  cron: GLOBAL.retention.purge_cron,
  method: "POST",
  isPaused: false,
};

beforeEach(() => {
  vi.clearAllMocks();
  q.list.mockResolvedValue([]);
  q.create.mockResolvedValue({ scheduleId: registered.scheduleId });
  q.publishJSON.mockResolvedValue({ messageId: "msg_1" });
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe("registerRetentionSchedule", () => {
  it("stops without a token", async () => {
    expect(await registerRetentionSchedule(undefined, true)).toBe(1);
    expect(q.config).not.toHaveBeenCalled();
  });

  it.each(["list", "create", "publishJSON"] as const)("answers 1 when %s fails, without the error's message", async (call) => {
    q[call].mockRejectedValue(new Error("401 for token-123"));
    expect(await registerRetentionSchedule("token-123", true)).toBe(1);
    expect(JSON.stringify([vi.mocked(console.error).mock.calls, vi.mocked(console.log).mock.calls])).not.toContain("token-123");
  });

  it.each([
    ["the same schedule", {}, 0],
    ["another address", { destination: "https://example.test/purge" }, 2],
    ["another time", { cron: "0 0 1 1 *" }, 2],
    ["another method", { method: "GET" }, 2],
    ["a paused schedule", { isPaused: true }, 2],
  ])("leaves %s as it is", async (_case, difference, code) => {
    q.list.mockResolvedValue([{ ...registered, ...difference }]);
    expect(await registerRetentionSchedule("token", true)).toBe(code);
    expect(q.create).not.toHaveBeenCalled();
    expect(q.publishJSON).not.toHaveBeenCalled();
  });

  it("creates nothing in a dry run, also when another schedule exists", async () => {
    q.list.mockResolvedValue([{ ...registered, scheduleId: "another" }]);
    expect(await registerRetentionSchedule("token", false)).toBe(0);
    expect(q.create).not.toHaveBeenCalled();
    expect(q.publishJSON).not.toHaveBeenCalled();
  });

  it("creates the schedule on the real service and sends one test delivery", async () => {
    expect(await registerRetentionSchedule("token", true)).toBe(0);
    expect(q.config).toHaveBeenCalledWith({ token: "token", devMode: false });
    expect(q.create).toHaveBeenCalledExactlyOnceWith({ destination: registered.destination, cron: registered.cron, scheduleId: registered.scheduleId });
    expect(q.publishJSON).toHaveBeenCalledExactlyOnceWith({ url: registered.destination, body: {} });
    expect(JSON.stringify(vi.mocked(console.log).mock.calls)).not.toContain('"token"');
  });
});
