// Ported from PR 175 (b1d115ee, 0ff45bff) so this branch's CI stops flaking: the request signal fired while budgetLeftMs still
// read 1 or more, so a stalled pre-send lookup surfaced as a plain abort instead of DeliveryPendingError
// (webhook_budget_supabase.test.ts, CI job 151077980156). Kept in its own file so it merges cleanly beside PR 175's copy.
import { describe, it, expect, vi } from "vitest";
import { requestSignal, budgetLeftMs } from "../src/webhook_budget";

const abortedLeft = (signal: AbortSignal, deadlineAt: number) =>
  new Promise<number>((resolve) => signal.addEventListener("abort", () => resolve(budgetLeftMs(deadlineAt)), { once: true }));

describe("requestSignal fires only after its deadline", () => {
  it("budgetLeftMs reads 0 whenever the request signal has fired", async () => {
    for (let i = 0; i < 40; i++) {
      const deadlineAt = Date.now() + 2 + (i % 5);
      expect(await abortedLeft(requestSignal(deadlineAt)!, deadlineAt)).toBe(0);
    }
  });

  it("a wall clock that steps back after arming does not fire the signal early", async () => {
    const realNow = Date.now.bind(Date);
    const deadlineAt = realNow() + 5;
    const signal = requestSignal(deadlineAt)!;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => realNow() - 30);
    try {
      expect(await abortedLeft(signal, deadlineAt)).toBe(0);
      expect((signal.reason as DOMException).name).toBe("TimeoutError");
    } finally {
      clock.mockRestore();
    }
  });
});
