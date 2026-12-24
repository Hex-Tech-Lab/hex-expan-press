import { beforeEach, describe, expect, it, vi } from "vitest";
import { ESIGN_CONFIG } from "../../config/esign.ts";

const h = vi.hoisted(() => ({ state: vi.fn(), report: vi.fn() }));
vi.mock("../../infrastructure/fault_reporter.ts", () => ({ reportPaymentFault: h.report }));
vi.mock("../../adapters/esign/esign.factory.ts", () => ({ createEsignAdapter: () => ({ forProvider: () => ({ envelopeState: h.state }) }) }));
import { reconcileEsignEnvelopesUseCase } from "../reconcile_esign_envelopes.ts";

const NOW = Date.parse("2026-12-25T01:00:00.000Z");
const settings = { getPortalSettings: async () => ({ esign: {} }) } as never;
const refs = (n: number) => Array.from({ length: n }, (_, i) => ({ provider: "firma", envelopeId: `env_${i}` }));
const paths = () => h.report.mock.calls.map(([, o]) => o.tags.path);

function run(list: ReturnType<typeof refs>, now: () => number = () => NOW) {
  const envelopes = { listEnvelopesWithoutConsent: vi.fn(async () => list) };
  const queue = { enqueue: vi.fn(async () => {}) };
  return { envelopes, queue, result: reconcileEsignEnvelopesUseCase(settings, envelopes, queue, now) };
}

beforeEach(() => vi.resetAllMocks());

describe("reconcileEsignEnvelopesUseCase", () => {
  it("looks back over the window of the settings", async () => {
    const { envelopes, result } = run([]);
    await expect(result).resolves.toEqual({ checked: 0, queued: 0, failed: 0, complete: true });
    expect(envelopes.listEnvelopesWithoutConsent).toHaveBeenCalledWith(new Date(NOW - ESIGN_CONFIG.reconcile_window_days * 86_400_000), ESIGN_CONFIG.reconcile_max_envelopes);
  });

  it("queues only finished envelopes, with the day in the job id and no sender, and reports each as missed", async () => {
    h.state.mockResolvedValueOnce("open").mockResolvedValueOnce("closed").mockResolvedValueOnce("finished");
    const { queue, result } = run(refs(3));
    await expect(result).resolves.toEqual({ checked: 3, queued: 1, failed: 0, complete: true });
    expect(queue.enqueue).toHaveBeenCalledExactlyOnceWith({ provider: "firma", envelopeId: "env_2", ip: null, userAgent: null }, "daily-2026-12-25");
    expect(paths()).toEqual(["missed_completion"]);
  });

  it("goes on after an envelope that cannot be checked, and counts and reports it", async () => {
    h.state.mockRejectedValueOnce(new Error("down")).mockResolvedValueOnce("finished");
    const { result } = run(refs(2));
    await expect(result).resolves.toEqual({ checked: 2, queued: 1, failed: 1, complete: true });
    expect(paths()).toEqual(["envelope_check_failed", "missed_completion"]);
  });

  it("stops at its time budget and says so", async () => {
    h.state.mockResolvedValue("open");
    let calls = 0;
    const { result } = run(refs(3), () => NOW + (calls++ < 2 ? 0 : ESIGN_CONFIG.reconcile_budget_ms + 1));
    await expect(result).resolves.toEqual({ checked: 1, queued: 0, failed: 0, complete: false });
    expect(paths()).toEqual(["run_incomplete"]);
  });

  it("a full list is reported, because more may be waiting", async () => {
    h.state.mockResolvedValue("open");
    await expect(run(refs(ESIGN_CONFIG.reconcile_max_envelopes)).result).resolves.toMatchObject({ complete: false });
    expect(paths()).toEqual(["run_incomplete"]);
  });
});
