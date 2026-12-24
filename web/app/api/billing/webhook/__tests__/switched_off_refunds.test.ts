import { describe, expect, it, vi } from "vitest";
import { settledRefundNotices } from "../switched_off_refunds";

// No currency the Node runtime lists has more than three minor digits, so UYW is given four here to reach that guard.
vi.mock("../../../../../../payments/src/sale_snapshot", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../../../../payments/src/sale_snapshot")>();
  return { ...actual, currencyMinorUnits: (code: string) => (code === "UYW" ? 4 : actual.currencyMinorUnits(code)) };
});

// The notices a switched-off rail turns into link revocations (ultrareview finding 7, PR 206). The route-level cases are in
// refund_ends_link.test.ts; these pin the selection and the amount conversion directly.
const refund = (over: Record<string, unknown> = {}) =>
  ({ eventType: "refund_issued", providerName: "whop", saleId: "pay_1", refundId: "rf_1", totalCents: 900, currency: "USD", occurredAt: "2026-12-24T00:00:00Z", rawPayload: {}, ...over }) as never;

describe("settledRefundNotices", () => {
  it("converts the amount by the currency's own minor unit", () => {
    expect(settledRefundNotices([refund()])).toEqual([{ saleId: "pay_1", refundId: "rf_1", refunded: { amount: 9, currency: "USD" } }]);
    expect(settledRefundNotices([refund({ totalCents: 1500, currency: "jpy" })])[0]).toMatchObject({ refunded: { amount: 1500, currency: "JPY" } });
    expect(settledRefundNotices([refund({ totalCents: 12345, currency: "KWD" })])[0]).toMatchObject({ refunded: { amount: 12.345, currency: "KWD" } });
  });

  it("treats a refund with no amount as a full reversal, and an unknown currency as no amount", () => {
    expect(settledRefundNotices([refund({ totalCents: undefined, currency: undefined })])[0]).toMatchObject({ refunded: "full" });
    const unknown = settledRefundNotices([refund({ currency: "ZZZ" })])[0] as Record<string, unknown>;
    expect(Object.hasOwn(unknown, "refunded")).toBe(false);
    const noCurrency = settledRefundNotices([refund({ currency: undefined })])[0] as Record<string, unknown>;
    expect(Object.hasOwn(noCurrency, "refunded")).toBe(false);
  });

  it("passes no amount for a four-digit currency whose amount does not fit thousandths, which revocation would round", () => {
    const rounded = settledRefundNotices([refund({ totalCents: 12345, currency: "UYW" })])[0] as Record<string, unknown>;
    expect(Object.hasOwn(rounded, "refunded")).toBe(false);
    expect(settledRefundNotices([refund({ totalCents: 12340, currency: "UYW" })])[0]).toMatchObject({ refunded: { amount: 1.234, currency: "UYW" } });
  });

  it("skips unsettled, unverifiable and non-refund events, and keeps the order of the rest", () => {
    const sale = { eventType: "sale_completed", providerName: "whop", saleId: "pay_9" } as never;
    const out = settledRefundNotices([refund({ settled: false }), refund({ amountUnverifiable: true }), sale, refund({ saleId: "pay_2", refundId: undefined }), refund({ saleId: "pay_3" })]);
    expect(out.map((n) => n.saleId)).toEqual(["pay_2", "pay_3"]);
    expect(Object.hasOwn(out[0]!, "refundId")).toBe(false);
  });
});
