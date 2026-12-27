import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ config: vi.fn(), publishJSON: vi.fn() }));
vi.mock("@upstash/qstash", () => ({
  Client: class {
    publishJSON = h.publishJSON;
    constructor(config: unknown) {
      h.config(config);
    }
  },
}));
import { queueMarkCopy } from "../src/mark_queue.ts";
import { DEFAULT_GLOBAL, GLOBAL } from "../src/settings_registry.ts";

const JOB = { provider: "whop", saleId: "pay_1", productAlias: "prod_1" };
const SANDBOX = "testdatabase";

describe("queueMarkCopy", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.stubEnv("QSTASH_TOKEN", "token");
    vi.stubEnv("PAYMENTS_SANDBOX_DATABASE_REF", SANDBOX);
    vi.stubEnv("SUPABASE_URL", "https://live.supabase.co");
    vi.stubEnv("DELIVERY_DOWNLOAD_ORIGIN", "");
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  it("publishes the job once, with the sale and nothing about the buyer", async () => {
    await queueMarkCopy({ ...JOB, buyerEmail: "a@b.test" } as typeof JOB, "webhook");
    expect(h.config).toHaveBeenCalledWith({ token: "token", baseUrl: GLOBAL.retention.qstash_url, devMode: false, retry: false });
    expect(h.publishJSON).toHaveBeenCalledExactlyOnceWith({
      url: `${DEFAULT_GLOBAL.delivery.download_origin}/api/billing/mark-copy`,
      body: { ...JOB, retries: GLOBAL.watermark.job_retries },
      retries: GLOBAL.watermark.job_retries,
      deduplicationId: expect.stringMatching(/^mark-[0-9a-f]{64}$/),
    });
  });

  it("gives the same request the same id, and any other sale, provider or trigger another one", async () => {
    for (const [provider, saleId, trigger] of [["whop", "a", "b"], ["whop", "a", "b"], ["paddle", "a", "b"], ["whop", "ab", ""], ["whop", "a", "c"]]) {
      await queueMarkCopy({ ...JOB, provider, saleId }, trigger);
    }
    const ids = h.publishJSON.mock.calls.map(([message]) => message.deduplicationId as string);
    expect(ids[1]).toBe(ids[0]);
    expect(new Set(ids).size).toBe(4);
  });

  it("a sandbox site sends the job to its own address", async () => {
    vi.stubEnv("SUPABASE_URL", `https://${SANDBOX}.supabase.co`);
    vi.stubEnv("DELIVERY_DOWNLOAD_ORIGIN", "https://books-test.example.com");
    await queueMarkCopy(JOB, "webhook");
    expect(h.publishJSON.mock.calls[0][0].url).toBe("https://books-test.example.com/api/billing/mark-copy");
  });

  it("a sandbox site without an address of its own sends nothing", async () => {
    vi.stubEnv("SUPABASE_URL", `https://${SANDBOX}.supabase.co`);
    await expect(queueMarkCopy(JOB, "webhook")).rejects.toThrow("DELIVERY_DOWNLOAD_ORIGIN");
    expect(h.publishJSON).not.toHaveBeenCalled();
  });

  it("throws without a token, and publishes nothing", async () => {
    vi.stubEnv("QSTASH_TOKEN", "");
    await expect(queueMarkCopy(JOB, "webhook")).rejects.toThrow("QSTASH_TOKEN is not set");
    expect(h.publishJSON).not.toHaveBeenCalled();
  });

  it("passes a refusal of QStash on", async () => {
    h.publishJSON.mockRejectedValue(new Error("quota"));
    await expect(queueMarkCopy(JOB, "webhook")).rejects.toThrow("quota");
  });

  it("gives up at its deadline", async () => {
    vi.useFakeTimers();
    h.publishJSON.mockReturnValue(new Promise(() => {}));
    const outcome = expect(queueMarkCopy(JOB, "webhook")).rejects.toThrow("did not accept the marking job");
    await vi.advanceTimersByTimeAsync(GLOBAL.watermark.queue_publish_timeout_ms);
    await outcome;
  });

  it("gives up at the caller's deadline when that comes first", async () => {
    vi.useFakeTimers();
    h.publishJSON.mockReturnValue(new Promise(() => {}));
    let ended = false;
    const outcome = expect(queueMarkCopy(JOB, "webhook", Date.now() + 50).finally(() => (ended = true))).rejects.toThrow("in time");
    await vi.advanceTimersByTimeAsync(49);
    expect(ended).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await outcome;
  });
});
