// What the job asks of the real delivery, stores and lock. What it does with their answers is in payments/test/mark_buyer_copy.pairwise.test.ts.
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

const h = vi.hoisted(() => ({ deliver: vi.fn(), mark: vi.fn(), lock: vi.fn(), client: vi.fn(), store: vi.fn(), key: vi.fn() }));
vi.mock("../../../../payments/src/delivery.ts", () => ({ deliverSaleForWebhook: h.deliver }));
vi.mock("../../../../payments/src/buyer_mark.ts", async (original) => ({ ...(await original<object>()), loadBuyerMarkKey: h.key }));
vi.mock("../../../../payments/src/supabase_admin.ts", () => ({ getSupabaseAdmin: h.client }));
vi.mock("../../../../payments/src/webhook_core.ts", async (original) => ({ ...(await original<object>()), withIdempotencyLock: h.lock }));
vi.mock("../../../adapters/storage/buyer_copies.adapter.ts", () => ({ getBuyerCopiesAdapter: h.store }));
vi.mock("../../../adapters/storage/r2.adapter.ts", async (original) => ({ ...(await original<object>()), getDeliveryStorageAdapter: () => ({}) }));
vi.mock("../mark_buyer_copy.ts", async (original) => ({ ...(await original<object>()), markBuyerCopy: h.mark }));
import { DeliveryPendingError } from "../../../../payments/src/delivery_errors.ts";
import { WebhookInFlightError } from "../../../../payments/src/webhook_core.ts";
import { FaultNotWrittenError, MarkCopyStoppedError, type MarkBuyerCopyDeps } from "../mark_buyer_copy.ts";
import { LINK_NOT_SENT } from "../../../../payments/src/sale_artifacts.ts";
import { GLOBAL } from "../../../../payments/src/settings_registry.ts";
import { runMarkCopyJob } from "../run_mark_copy_job.ts";

const JOB = { provider: "whop", saleId: "pay_1", productAlias: "prod_1" };
const RUN = { tries: 1, lastTry: false };

beforeEach(() => {
  vi.resetAllMocks();
  h.client.mockResolvedValue({});
  h.lock.mockImplementation(async (_key: string, work: (fence?: number) => Promise<unknown>) => work(7));
  h.mark.mockImplementation(async (_job: unknown, deps: MarkBuyerCopyDeps) => {
    await deps.deliver("a@b.test", "p1");
    return "done";
  });
});

describe("runMarkCopyJob", () => {
  it("sends the link as one that serves only the buyer's own copy, with the fence of its own lock", async () => {
    const before = Date.now();
    expect(await runMarkCopyJob(JOB, RUN)).toBe("done");
    expect(h.deliver).toHaveBeenCalledExactlyOnceWith({ ...JOB, buyerEmail: "a@b.test", copyOfProduct: "p1", fence: 7, deadlineAt: expect.any(Number) });
    const { deadlineAt } = h.deliver.mock.calls[0][0] as { deadlineAt: number };
    expect(deadlineAt).toBeGreaterThan(before);
    expect(deadlineAt).toBeLessThanOrEqual(Date.now() + GLOBAL.payments.sync_http_timeout_ms);
    // The webhook's own lock stays taken for minutes after the sale, so this must be another one.
    expect(h.lock.mock.calls[0][0]).toBe(`${GLOBAL.payments.webhook_lock_sale_prefix}mark:whop:pay_1`);
  });

  it("gives the store only the time that is left of the job", async () => {
    vi.useFakeTimers();
    try {
      await runMarkCopyJob(JOB, RUN);
      const left = h.store.mock.calls[0][0] as () => number;
      expect(left()).toBe(GLOBAL.watermark.job_budget_ms);
      vi.advanceTimersByTime(GLOBAL.watermark.job_budget_ms - 1);
      expect(left()).toBe(1);
      vi.advanceTimersByTime(5000);
      expect(left()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  /** A database that keeps what is written, and when its signal ends. */
  function writesTo(writes: Array<{ values: object; signal: AbortSignal }>) {
    h.client.mockResolvedValue({
      from: () => ({
        select: () => { const read = { eq: () => read, abortSignal: () => read, maybeSingle: async () => ({ data: { status: "pending", attempts: 0, last_error: null }, error: null }) }; return read; },
        update: (values: object) => {
          const query = { eq: () => query, in: () => query, not: () => query, select: () => query, abortSignal: async (signal: AbortSignal) => (writes.push({ values, signal }), { data: [{ sale_id: "pay_1" }], error: null }) };
          return query;
        },
      }),
    });
  }

  it.each<[string, () => void, boolean]>([
    ["the key is missing", () => h.key.mockImplementation(() => { throw new Error("BUYER_MARK_KEY is missing"); }), true],
    ["the lock cannot be asked", () => h.lock.mockRejectedValue(new Error("Redis is down")), true],
    ["the job could outlive its lock", () => void vi.spyOn(GLOBAL.payments, "webhook_lock_ttl_seconds", "get").mockReturnValue(GLOBAL.watermark.job_budget_ms / 1000), true],
    ["another run holds the lock", () => h.lock.mockRejectedValue(new WebhookInFlightError("k")), false],
    ["the job has written the row itself", () => h.mark.mockRejectedValue(new MarkCopyStoppedError("wrong_sha", "no")), false],
  ])("on the last try, when %s, the row says that the tries are used up: %s", async (_name, breakIt, written) => {
    onTestFinished(() => void vi.restoreAllMocks());
    const writes: Array<{ values: object; signal: AbortSignal }> = [];
    writesTo(writes);
    breakIt();
    await expect(runMarkCopyJob(JOB, RUN)).rejects.toThrow();
    expect(writes).toEqual([]);
    await expect(runMarkCopyJob(JOB, { tries: 5, lastTry: true })).rejects.toThrow();
    expect(writes[0]?.values).toEqual(written ? { status: "failed", last_error: "tries_used_up", attempts: 5 } : undefined);
  });

  it("on the last try, a fault that could not be written is written once more under its own name", async () => {
    const writes: Array<{ values: object; signal: AbortSignal }> = [];
    writesTo(writes);
    h.mark.mockRejectedValue(new FaultNotWrittenError("wrong_sha", "no"));
    await expect(runMarkCopyJob(JOB, { tries: 5, lastTry: true })).rejects.toThrow("no");
    expect(writes[0]?.values).toEqual({ status: "failed", last_error: "wrong_sha", attempts: 5 });
  });

  it("a last try that is cut off at its time limit can still say so", async () => {
    vi.useFakeTimers();
    // The real one runs on a clock of its own, which fake timers do not move.
    const signals: AbortSignal[] = [];
    const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(), ms);
      signals.push(controller.signal);
      return controller.signal;
    });
    try {
      const writes: Array<{ values: object; signal: AbortSignal }> = [];
      writesTo(writes);
      h.mark.mockReturnValue(new Promise(() => {}));
      const cut = runMarkCopyJob(JOB, { tries: 5, lastTry: true }).catch((err: unknown) => err);
      await vi.advanceTimersByTimeAsync(GLOBAL.watermark.job_budget_ms);
      expect(await cut).toBeInstanceOf(DeliveryPendingError);
      expect(writes[0].values).toMatchObject({ status: "failed", last_error: "tries_used_up" });
      expect(signals.map((signal) => signal.aborted)).toContain(true);
      expect(writes[0].signal.aborted).toBe(false);
    } finally {
      timeout.mockRestore();
      vi.useRealTimers();
    }
  });

  it("a run that is cut off at its time limit hands its end to the lock", async () => {
    vi.useFakeTimers();
    try {
      let end = () => {};
      h.mark.mockReturnValue(new Promise((resolve) => (end = () => resolve("done"))));
      const cut = runMarkCopyJob(JOB, RUN).catch((err: unknown) => err as DeliveryPendingError);
      await vi.advanceTimersByTimeAsync(GLOBAL.watermark.job_budget_ms);
      const err = (await cut) as DeliveryPendingError;
      expect(err).toBeInstanceOf(DeliveryPendingError);
      let released = false;
      void err.backgroundWork?.then(() => (released = true));
      await vi.advanceTimersByTimeAsync(1000);
      expect(released).toBe(false);
      end();
      await vi.advanceTimersByTimeAsync(0);
      expect(released).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a run that is cut off after the copy is built leaves a row the daily check lists", async () => {
    vi.useFakeTimers();
    try {
      const writes: object[] = [];
      const query = { eq: () => query, in: () => query, select: () => query, abortSignal: async () => ({ data: [{ sale_id: "pay_1" }], error: null }) };
      h.client.mockResolvedValue({ from: () => ({ update: (values: object) => (writes.push(values), query) }) });
      h.mark.mockImplementation(async (_job: unknown, deps: MarkBuyerCopyDeps) => {
        await deps.recordBuilt("sales/x/b.pdf");
        return new Promise(() => {});
      });
      const cut = runMarkCopyJob(JOB, RUN).catch((err: unknown) => err);
      await vi.advanceTimersByTimeAsync(GLOBAL.watermark.job_budget_ms);
      expect(await cut).toBeInstanceOf(DeliveryPendingError);
      expect(writes).toEqual([{ status: "built", built_at: expect.any(String), last_error: LINK_NOT_SENT }]);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ["a mark key", () => h.key.mockImplementation(() => { throw new Error("BUYER_MARK_KEY is missing"); }), "BUYER_MARK_KEY"],
    ["a store for copies", () => h.store.mockImplementation(() => { throw new Error("the store is not set up"); }), "not set up"],
    ["a database", () => h.client.mockResolvedValue(null), "no database client"],
  ])("does nothing without %s", async (_name, breakIt, message) => {
    breakIt();
    await expect(runMarkCopyJob(JOB, RUN)).rejects.toThrow(message);
    expect(h.mark).not.toHaveBeenCalled();
  });
});
