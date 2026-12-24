import { beforeEach, describe, expect, it, vi } from "vitest";

const create = vi.hoisted(() => vi.fn());
vi.mock("../../../../../../src/adapters/payments/whop_checkout", () => ({ createWhopConsentCheckout: create }));

import { GLOBAL } from "../../../../../../payments/src/settings_registry";
import { resetSharedConsentCheckoutsForTest, sharedConsentCheckoutCountForTest, sharedWhopConsentCheckout } from "../consent-checkout-reuse";

const INPUT = { railUrl: "https://whop.com/checkout/plan_a", consent: true as const, productId: "p1" };
const REUSE = GLOBAL.payments.whop_consent_checkout_reuse_ms;

describe("one Whop consent checkout is shared by the buyers of a product", () => {
  beforeEach(() => {
    resetSharedConsentCheckoutsForTest();
    let n = 0;
    create.mockReset().mockImplementation(async () => ({ ok: true, url: `https://whop.com/checkout/ch_${(n += 1)}`, planId: "plan_a" }));
  });

  it("makes one for a hundred requests, and a new one when the time is over", async () => {
    const urls = await Promise.all(Array.from({ length: 100 }, (_, i) => sharedWhopConsentCheckout(INPUT, i)));
    expect(new Set(urls.map((u) => u.ok && u.url))).toEqual(new Set(["https://whop.com/checkout/ch_1"]));
    expect(create).toHaveBeenCalledTimes(1);
    expect(await sharedWhopConsentCheckout(INPUT, REUSE - 1)).toMatchObject({ url: "https://whop.com/checkout/ch_1" });
    expect(await sharedWhopConsentCheckout(INPUT, REUSE)).toMatchObject({ url: "https://whop.com/checkout/ch_2" });
  });

  it("keeps its age on a clock that a corrected system time cannot move", async () => {
    const wall = vi.spyOn(Date, "now").mockReturnValue(10 * REUSE);
    const steady = vi.spyOn(performance, "now").mockReturnValue(0);
    try {
      expect(await sharedWhopConsentCheckout(INPUT)).toMatchObject({ url: "https://whop.com/checkout/ch_1" });
      wall.mockReturnValue(0); // the system time is set back, while the checkout really gets old
      steady.mockReturnValue(REUSE);
      expect(await sharedWhopConsentCheckout(INPUT)).toMatchObject({ url: "https://whop.com/checkout/ch_2" });
    } finally {
      wall.mockRestore();
      steady.mockRestore();
    }
  });

  it("never gives one product or rail the checkout of another", async () => {
    await sharedWhopConsentCheckout(INPUT, 0);
    await sharedWhopConsentCheckout({ ...INPUT, productId: "p2" }, 0);
    await sharedWhopConsentCheckout({ ...INPUT, railUrl: "https://whop.com/checkout/plan_b" }, 0);
    expect(create).toHaveBeenCalledTimes(3);
  });

  it("forgets the checkouts of other products once their time is over", async () => {
    await sharedWhopConsentCheckout(INPUT, 0);
    await sharedWhopConsentCheckout({ ...INPUT, productId: "p2" }, 1);
    await sharedWhopConsentCheckout({ ...INPUT, productId: "p3" }, REUSE);
    expect(sharedConsentCheckoutCountForTest()).toBe(2);
  });

  it("keeps no failure: the next buyer gets a new try", async () => {
    create.mockResolvedValueOnce({ ok: false, reason: "down" }).mockRejectedValueOnce(new Error("lost"));
    expect(await sharedWhopConsentCheckout(INPUT, 0)).toEqual({ ok: false, reason: "down" });
    await expect(sharedWhopConsentCheckout(INPUT, 1)).rejects.toThrow("lost");
    expect(await sharedWhopConsentCheckout(INPUT, 2)).toMatchObject({ ok: true });
  });
});
