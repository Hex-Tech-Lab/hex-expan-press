import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ESIGN_CONFIG } from "../../../config/esign.ts";

const h = vi.hoisted(() => ({ config: vi.fn(), publishJSON: vi.fn() }));
vi.mock("@upstash/qstash", () => ({ Client: class { publishJSON = h.publishJSON; constructor(config: unknown) { h.config(config); } } }));
import { QstashEvidenceQueue } from "../qstash_evidence_queue.ts";

const JOB = { provider: "firma", envelopeId: "env_1", ip: null, userAgent: null };

describe("QstashEvidenceQueue", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.stubEnv("QSTASH_TOKEN", "token");
    vi.stubEnv("NEXT_PUBLIC_SITE_ORIGIN", "https://site.example.test");
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  it("publishes the job once to the job route, with an id QStash accepts", async () => {
    await new QstashEvidenceQueue().enqueue({ ...JOB, envelopeId: "env:1 x" }, "webhook");
    expect(h.config).toHaveBeenCalledWith({ token: "token", baseUrl: ESIGN_CONFIG.qstash_url, devMode: false, retry: false });
    expect(h.publishJSON).toHaveBeenCalledExactlyOnceWith({
      url: "https://site.example.test/api/esign/complete", body: { ...JOB, envelopeId: "env:1 x" }, retries: ESIGN_CONFIG.evidence_job_retries, deduplicationId: expect.stringMatching(/^esign-[0-9a-f]{64}$/),
    });
  });

  it("gives the same job the same id, and any other envelope or trigger another one", async () => {
    const longest = "a".repeat(128);
    for (const [envelopeId, trigger] of [["env_1", "webhook"], ["env_1", "webhook"], ["env_1", "a b"], ["env_1", "a_b"], ["env_1-a", "b"], ["env_1", "a-b"], [longest, "webhook"]]) {
      await new QstashEvidenceQueue().enqueue({ ...JOB, envelopeId }, trigger);
    }
    const ids = h.publishJSON.mock.calls.map(([message]) => message.deduplicationId as string);
    expect(ids[1]).toBe(ids[0]);
    expect(new Set(ids).size).toBe(6);
    expect(Math.max(...ids.map((id) => id.length))).toBeLessThanOrEqual(100);
  });

  it.each(["QSTASH_TOKEN", "NEXT_PUBLIC_SITE_ORIGIN"])("throws when %s is not set, and publishes nothing", async (name) => {
    vi.stubEnv(name, "");
    await expect(new QstashEvidenceQueue().enqueue(JOB, "webhook")).rejects.toThrow(`${name} is not set`);
    expect(h.publishJSON).not.toHaveBeenCalled();
  });

  it("passes a refusal of QStash on", async () => {
    h.publishJSON.mockRejectedValue(new Error("quota"));
    await expect(new QstashEvidenceQueue().enqueue(JOB, "webhook")).rejects.toThrow("quota");
  });

  it("gives up at its deadline, which is under the 5 seconds Firma waits", async () => {
    vi.useFakeTimers();
    h.publishJSON.mockReturnValue(new Promise(() => {}));
    const outcome = expect(new QstashEvidenceQueue().enqueue(JOB, "webhook")).rejects.toThrow("did not accept");
    await vi.advanceTimersByTimeAsync(ESIGN_CONFIG.queue_publish_timeout_ms);
    await outcome;
    expect(ESIGN_CONFIG.queue_publish_timeout_ms).toBeLessThan(5_000);
    expect(ESIGN_CONFIG.terminal_reject_audit_timeout_ms).toBeLessThan(5_000);
  });
});
