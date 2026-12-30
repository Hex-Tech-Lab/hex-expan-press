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
import { registerRetentionSchedule, runCli } from "../register-retention-schedule.ts";

const ORIGIN = GLOBAL.delivery.download_origin;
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
    expect(await registerRetentionSchedule(undefined, ORIGIN)).toBe(1);
    expect(q.config).not.toHaveBeenCalled();
  });

  it.each(["list", "create", "publishJSON"] as const)("answers 1 when %s fails, without the error's message", async (call) => {
    q[call].mockRejectedValue(new Error("401 for token-123"));
    expect(await registerRetentionSchedule("token-123", ORIGIN)).toBe(1);
    expect(JSON.stringify([vi.mocked(console.error).mock.calls, vi.mocked(console.log).mock.calls])).not.toContain("token-123");
  });

  it.each([
    ["another address", { destination: "https://example.test/purge" }, 2],
    ["another time", { cron: "0 0 1 1 *" }, 2],
    ["another method", { method: "GET" }, 2],
    ["a paused schedule", { isPaused: true }, 2],
  ])("leaves %s as it is", async (_case, difference, code) => {
    q.list.mockResolvedValue([{ ...registered, ...difference }]);
    expect(await registerRetentionSchedule("token", ORIGIN)).toBe(code);
    expect(q.create).not.toHaveBeenCalled();
    expect(q.publishJSON).not.toHaveBeenCalled();
  });

  it("sends the test delivery again when the schedule already matches, and changes nothing else", async () => {
    q.list.mockResolvedValue([registered]);
    expect(await registerRetentionSchedule("token", ORIGIN)).toBe(0);
    expect(q.create).not.toHaveBeenCalled();
    expect(q.publishJSON).toHaveBeenCalledExactlyOnceWith({ url: registered.destination, body: {} });
  });

  it("sends nothing in a dry run when the schedule matches", async () => {
    q.list.mockResolvedValue([registered]);
    expect(await registerRetentionSchedule("token")).toBe(0);
    expect(q.publishJSON).not.toHaveBeenCalled();
  });

  it("TEST has a name of its own, also when LIVE's schedule is in the same account", async () => {
    vi.stubEnv("SUPABASE_URL", "https://testref00000000000000.supabase.co");
    vi.stubEnv("PAYMENTS_SANDBOX_DATABASE_REF", "testref00000000000000");
    q.list.mockResolvedValue([{ scheduleId: GLOBAL.retention.purge_schedule_id, destination: "https://live.example.test/job", cron: "0 0 * * *", method: "POST", isPaused: false }]);
    expect(await registerRetentionSchedule("token", ORIGIN)).toBe(0);
    expect(q.create).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ scheduleId: GLOBAL.retention.purge_schedule_id_sandbox }));
    expect(GLOBAL.retention.purge_schedule_id_sandbox).not.toBe(GLOBAL.retention.purge_schedule_id);
    vi.unstubAllEnvs();
  });

  it("refuses another site before it contacts QStash", async () => {
    expect(await registerRetentionSchedule("token", "https://other.test")).toBe(1);
    expect(q.config).not.toHaveBeenCalled();
  });

  it("creates nothing in a dry run, also when another schedule exists", async () => {
    q.list.mockResolvedValue([{ ...registered, scheduleId: "another" }]);
    expect(await registerRetentionSchedule("token")).toBe(0);
    expect(q.create).not.toHaveBeenCalled();
    expect(q.publishJSON).not.toHaveBeenCalled();
  });

  it("creates the schedule on the real service and sends one test delivery", async () => {
    expect(await registerRetentionSchedule("token", ORIGIN)).toBe(0);
    expect(q.config).toHaveBeenCalledWith({ token: "token", baseUrl: GLOBAL.retention.qstash_url, devMode: false });
    expect(q.create).toHaveBeenCalledExactlyOnceWith({ destination: registered.destination, cron: registered.cron, scheduleId: registered.scheduleId });
    expect(q.publishJSON).toHaveBeenCalledExactlyOnceWith({ url: registered.destination, body: {} });
    expect(JSON.stringify(vi.mocked(console.log).mock.calls)).not.toContain('"token"');
  });
});

describe("runCli", () => {
  beforeEach(() => vi.stubEnv("QSTASH_TOKEN", "token"));
  afterEach(() => vi.unstubAllEnvs());

  it.each([
    ["a dry run", [], 0, 0],
    ["apply with the origin", ["--apply", "--origin", ORIGIN], 0, 1],
    ["apply alone", ["--apply"], 1, 0],
    ["origin alone", ["--origin", ORIGIN], 1, 0],
    ["a misspelt flag", ["--aply", "--origin", ORIGIN], 1, 0],
    ["an extra argument", ["--apply", "--origin", ORIGIN, "extra"], 1, 0],
  ])("%s", async (_case, argv, code, created) => {
    expect(await runCli(argv)).toBe(code);
    expect(q.create).toHaveBeenCalledTimes(created);
  });
});
