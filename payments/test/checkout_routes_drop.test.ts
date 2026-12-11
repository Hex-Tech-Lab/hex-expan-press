import { describe, it, expect, vi } from "vitest";

vi.mock("../src/fault_reporter.ts", () => ({ reportPaymentFault: vi.fn() }));

import { checkoutRoutes } from "../src/checkout_routes.ts";
import { reportPaymentFault } from "../src/fault_reporter.ts";
import type { PaymentRouting } from "../config/routing.ts";

const distribute: PaymentRouting = {
  mode: "distribute",
  single: { primary: "whop", fallback: null },
  distribute: { weights: [{ provider: "whop", weight: 50 }, { provider: "paddle", weight: 50 }] },
  cascade: { order: [] },
  two_d: { weights: [] },
} as unknown as PaymentRouting;

describe("checkout routes: a configured provider with no rail is reported, not silently dropped", () => {
  it("distribute 50/50 with no paddle rail reports the paddle drop at warning level", () => {
    const routes = checkoutRoutes([{ provider: "whop" }] as never, distribute);
    expect(routes.map((r) => r.provider)).toEqual(["whop"]);
    expect(reportPaymentFault).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ level: "warning", tags: expect.objectContaining({ provider: "paddle", path: "route_dropped" }) }),
    );
  });

  it("cascade mode with a configured provider that has no rail reports the drop and keeps the rest of the order", () => {
    const cascade = { mode: "cascade", single: { primary: "whop", fallback: null }, distribute: { weights: [] }, cascade: { order: ["whop", "paddle"] }, two_d: { weights: [], cascade: [] } } as unknown as PaymentRouting;
    const routes = checkoutRoutes([{ provider: "whop" }] as never, cascade);
    expect(routes.map((r) => r.provider)).toEqual(["whop"]);
    expect(reportPaymentFault).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ tags: expect.objectContaining({ provider: "paddle", path: "route_dropped" }) }),
    );
  });

  it("two_d mode reports a cascade provider with no rail, not only the weighted ones", () => {
    const twoD = { mode: "two_d", single: { primary: "whop", fallback: null }, distribute: { weights: [] }, cascade: { order: [] }, two_d: { weights: [{ provider: "whop", weight: 50 }], cascade: ["paddle"] } } as unknown as PaymentRouting;
    const routes = checkoutRoutes([{ provider: "whop" }] as never, twoD);
    expect(routes.map((r) => r.provider)).toEqual(["whop"]);
    expect(reportPaymentFault).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ tags: expect.objectContaining({ provider: "paddle", path: "route_dropped" }) }),
    );
  });

  it("single mode with a configured fallback that has no rail reports the drop", () => {
    const single = { mode: "single", single: { primary: "whop", fallback: "paddle" }, distribute: { weights: [] }, cascade: { order: [] }, two_d: { weights: [], cascade: [] } } as unknown as PaymentRouting;
    const routes = checkoutRoutes([{ provider: "whop" }] as never, single);
    expect(routes.map((r) => r.provider)).toEqual(["whop"]);
    expect(reportPaymentFault).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ tags: expect.objectContaining({ provider: "paddle", path: "route_dropped" }) }),
    );
  });
});
