// What the job asks of the real delivery, stores and lock. What it does with their answers is in payments/test/mark_buyer_copy.pairwise.test.ts.
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ deliver: vi.fn(), mark: vi.fn(), lock: vi.fn(), client: vi.fn(), store: vi.fn(), key: vi.fn() }));
vi.mock("../../../../payments/src/delivery.ts", () => ({ deliverSaleForWebhook: h.deliver }));
vi.mock("../../../../payments/src/buyer_mark.ts", async (original) => ({ ...(await original<object>()), loadBuyerMarkKey: h.key }));
vi.mock("../../../../payments/src/supabase_admin.ts", () => ({ getSupabaseAdmin: h.client }));
vi.mock("../../../../payments/src/webhook_core.ts", async (original) => ({ ...(await original<object>()), withIdempotencyLock: h.lock }));
vi.mock("../../../adapters/storage/buyer_copies.adapter.ts", () => ({ getBuyerCopiesAdapter: h.store }));
vi.mock("../../../adapters/storage/r2.adapter.ts", async (original) => ({ ...(await original<object>()), getDeliveryStorageAdapter: () => ({}) }));
vi.mock("../mark_buyer_copy.ts", async (original) => ({ ...(await original<object>()), markBuyerCopy: h.mark }));
import { DeliveryPendingError } from "../../../../payments/src/delivery_errors.ts";
import type { MarkBuyerCopyDeps } from "../mark_buyer_copy.ts";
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
    expect(deadlineAt).toBeLessThanOrEqual(Date.now() + GLOBAL.payments.webhook_total_budget_ms);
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
