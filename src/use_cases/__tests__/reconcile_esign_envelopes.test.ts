import { beforeEach, describe, expect, it, vi } from "vitest";
import { ESIGN_CONFIG } from "../../config/esign.ts";

const h = vi.hoisted(() => ({ state: vi.fn(), report: vi.fn(), key: "live" }));
vi.mock("../../infrastructure/fault_reporter.ts", () => ({ reportPaymentFault: h.report }));
vi.mock("../../adapters/esign/esign.factory.ts", () => ({ createEsignAdapter: () => ({ forProvider: () => ({ envelopeState: h.state, canReopen: ({ providerMode }: { providerMode: string }) => providerMode === h.key }) }) }));
import { reconcileEsignEnvelopesUseCase } from "../reconcile_esign_envelopes.ts";

const NOW = Date.parse("2026-12-25T01:00:00.000Z");
const settings = { getPortalSettings: async () => ({ esign: {} }) } as never;
const refs = (n: number) => Array.from({ length: n }, (_, i) => ({ provider: "firma", envelopeId: `env_${i}`, providerMode: "live" as "live" | "test" }));
const paths = () => h.report.mock.calls.map(([, o]) => o.tags.path);

function run(list: ReturnType<typeof refs>, now: () => number = () => NOW) {
  const envelopes = { listEnvelopesWithoutConsent: vi.fn(async () => list) };
  const queue = { enqueue: vi.fn(async () => {}) };
  return { envelopes, queue, result: reconcileEsignEnvelopesUseCase(settings, envelopes, queue, now) };
}

beforeEach(() => {
  vi.resetAllMocks();
  h.key = "live";
});
const levels = () => h.report.mock.calls.map(([, o]) => o.level);

describe("reconcileEsignEnvelopesUseCase", () => {
  it("looks back over the window of the settings", async () => {
    const { envelopes, result } = run([]);
    await expect(result).resolves.toEqual({ checked: 0, queued: 0, gone: 0, skipped: 0, failed: 0, complete: true });
    expect(envelopes.listEnvelopesWithoutConsent).toHaveBeenCalledWith(new Date(NOW - ESIGN_CONFIG.reconcile_window_days * 86_400_000), expect.any(AbortSignal));
  });

  it("queues only finished envelopes, with the day in the job id, and reports each as missed", async () => {
    h.state.mockResolvedValueOnce("open").mockResolvedValueOnce("closed").mockResolvedValueOnce("finished");
    const { queue, result } = run(refs(3));
    await expect(result).resolves.toEqual({ checked: 3, queued: 1, gone: 0, skipped: 0, failed: 0, complete: true });
    expect(queue.enqueue).toHaveBeenCalledExactlyOnceWith({ provider: "firma", envelopeId: "env_2" }, "daily-2026-12-25");
    expect(paths()).toEqual(["missed_completion"]);
  });

  it("goes on after an envelope that cannot be checked, and counts and reports it", async () => {
    h.state.mockRejectedValueOnce(new Error("down")).mockResolvedValueOnce("finished");
    const { result } = run(refs(2));
    await expect(result).resolves.toEqual({ checked: 2, queued: 1, gone: 0, skipped: 0, failed: 1, complete: true });
    expect(paths()).toEqual(["envelope_check_failed", "missed_completion"]);
  });

  it("an envelope the provider does not have any more is reported and does not fail the run", async () => {
    h.state.mockRejectedValueOnce(Object.assign(new Error("not found"), { status: 404 })).mockResolvedValueOnce("finished");
    const { queue, result } = run(refs(2));
    await expect(result).resolves.toEqual({ checked: 2, queued: 1, gone: 1, skipped: 0, failed: 0, complete: true });
    expect(queue.enqueue).toHaveBeenCalledOnce();
    expect(paths()).toEqual(["envelope_gone", "missed_completion"]);
    expect(levels()[0]).toBe("error");
  });

  it("live agreements behind a test key are reported once as an error", async () => {
    h.key = "test";
    const { result } = run(refs(3));
    await expect(result).resolves.toEqual({ checked: 0, queued: 0, gone: 0, skipped: 3, failed: 0, complete: true });
    expect(h.state).not.toHaveBeenCalled();
    expect(paths()).toEqual(["live_behind_test_key"]);
    expect(levels()).toEqual(["error"]);
  });

  it("does not ask about a test agreement when the key is live, and stays quiet about it", async () => {
    h.state.mockResolvedValue("finished");
    const [test, live] = refs(2);
    const { queue, result } = run([{ ...test, providerMode: "test" }, live]);
    await expect(result).resolves.toEqual({ checked: 1, queued: 1, gone: 0, skipped: 1, failed: 0, complete: true });
    expect(h.state).toHaveBeenCalledExactlyOnceWith("env_1");
    expect(queue.enqueue).toHaveBeenCalledOnce();
    expect(paths()).toEqual(["missed_completion"]);
  });

  it("stops at its time budget and says so", async () => {
    h.state.mockResolvedValue("open");
    let calls = 0;
    const { result } = run(refs(3), () => NOW + (calls++ < 2 ? 0 : ESIGN_CONFIG.reconcile_budget_ms + 1));
    await expect(result).resolves.toEqual({ checked: 1, queued: 0, gone: 0, skipped: 0, failed: 0, complete: false });
    expect(paths()).toEqual(["run_incomplete"]);
  });

  it("every envelope is reached, also when each run has time for only one: runs start at different places", async () => {
    h.state.mockResolvedValue("open");
    for (let offset = 0; offset < 3; offset++) {
      let calls = 0;
      await run(refs(3), () => NOW + offset + (calls++ < 2 ? 0 : ESIGN_CONFIG.reconcile_budget_ms + 1)).result;
    }
    expect(h.state.mock.calls.flat().sort()).toEqual(["env_0", "env_1", "env_2"]);
  });
});
