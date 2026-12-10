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
});
