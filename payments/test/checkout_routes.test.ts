import { describe, it, expect } from "vitest";
import { checkoutRoutes, validateRouting } from "../src/checkout_routes.ts";
import { PAYMENT_PROVIDER_SWITCHES, PAYMENT_ROUTING, type PaymentRouting } from "../config/routing.ts";
import { DEFAULT_PAYMENT_PROVIDERS } from "../src/settings_registry.ts";

const whop = { provider: "whop" };
const paddle = { provider: "paddle" };
const BOTH_KYC = { whop: true, paddle: true };

describe("phase 1 routing config (payments/config/routing.ts)", () => {
  it("ships a valid config: single mode, whop primary, no fallback", () => {
    expect(validateRouting()).toEqual([]);
    expect(PAYMENT_ROUTING.mode).toBe("single");
    expect(PAYMENT_ROUTING.single).toEqual({ primary: "whop", fallback: null });
  });

  it("has an explicit on/off switch for every catalogue provider (no default)", () => {
    for (const name of Object.keys(DEFAULT_PAYMENT_PROVIDERS)) {
      expect(typeof PAYMENT_PROVIDER_SWITCHES[name]?.enabled, `switch for ${name}`).toBe("boolean");
    }
    expect(PAYMENT_PROVIDER_SWITCHES.whop.enabled).toBe(true);
    expect(PAYMENT_PROVIDER_SWITCHES.paddle.enabled).toBe(false);
  });
});

describe("breaker window (cubic, PR 170)", () => {
  it("the tracked routing config carries the breaker window and validation refuses a bad one", () => {
    expect(PAYMENT_ROUTING.breaker_down_ms).toBe(15 * 60 * 1000);
    expect(validateRouting()).not.toContain("breaker_down_ms_invalid");
    for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(validateRouting({ ...PAYMENT_ROUTING, breaker_down_ms: bad }), String(bad)).toContain("breaker_down_ms_invalid");
    }
  });
});

describe("checkoutRoutes, mode single", () => {
  it("offers only the primary when the product has its rail", () => {
    expect(checkoutRoutes([whop])).toEqual([{ provider: "whop", weight: 1 }]);
  });

  it("offers nothing when the product has no primary rail (a paddle rail alone does not sell)", () => {
    expect(checkoutRoutes([paddle])).toEqual([]);
  });

  it("ignores a paddle row next to whop: a buyer cannot be sent to an unrouted provider", () => {
    expect(checkoutRoutes([whop, paddle])).toEqual([{ provider: "whop", weight: 1 }]);
  });

  it("adds the fallback as a weight-0 route only when the fallback rail exists", () => {
    const single: PaymentRouting = { ...PAYMENT_ROUTING, single: { primary: "whop", fallback: "paddle" }, kyc_passed: BOTH_KYC };
    expect(checkoutRoutes([whop, paddle], single)).toEqual([
      { provider: "whop", weight: 1 },
      { provider: "paddle", weight: 0 },
    ]);
    expect(checkoutRoutes([whop], single)).toEqual([{ provider: "whop", weight: 1 }]);
  });
});

describe("checkoutRoutes, mode distribute", () => {
  const distribute: PaymentRouting = {
    ...PAYMENT_ROUTING,
    mode: "distribute",
    distribute: { weights: [{ provider: "whop", weight: 70 }, { provider: "paddle", weight: 30 }] },
    kyc_passed: BOTH_KYC,
  };

  it("passes the configured weights for providers that have a rail", () => {
    expect(checkoutRoutes([whop, paddle], distribute)).toEqual([
      { provider: "whop", weight: 70 },
      { provider: "paddle", weight: 30 },
    ]);
  });

  it("does not offer a provider that has no rail for this product", () => {
    expect(checkoutRoutes([whop], distribute)).toEqual([{ provider: "whop", weight: 70 }]);
  });
});

describe("checkoutRoutes, mode cascade", () => {
  const cascade: PaymentRouting = { ...PAYMENT_ROUTING, mode: "cascade", cascade: { order: ["whop", "paddle"] }, kyc_passed: BOTH_KYC };

  it("offers the ordered providers as weight-0 routes, in order, for the ones with rails", () => {
    expect(checkoutRoutes([paddle, whop], cascade)).toEqual([
      { provider: "whop", weight: 0 },
      { provider: "paddle", weight: 0 },
    ]);
    expect(checkoutRoutes([paddle], cascade)).toEqual([{ provider: "paddle", weight: 0 }]);
  });
});

describe("checkoutRoutes, mode two_d", () => {
  const twoD: PaymentRouting = {
    ...PAYMENT_ROUTING,
    mode: "two_d",
    two_d: { weights: [{ provider: "whop", weight: 80 }], cascade: ["paddle"] },
    kyc_passed: BOTH_KYC,
  };

  it("distributes across the first tier and cascades to the second tier behind it", () => {
    expect(checkoutRoutes([whop, paddle], twoD)).toEqual([
      { provider: "whop", weight: 80 },
      { provider: "paddle", weight: 0 },
    ]);
  });
});

describe("validateRouting (contract violations fail closed)", () => {
  it("rejects a second provider in any mode until both KYCs have passed", () => {
    const early: PaymentRouting = { ...PAYMENT_ROUTING, single: { primary: "whop", fallback: "paddle" }, kyc_passed: { whop: true, paddle: false } };
    expect(validateRouting(early)).toContain("second_provider_before_both_kyc");
  });

  it("rejects an unknown mode", () => {
    expect(validateRouting({ ...PAYMENT_ROUTING, mode: "random" as "single" })).toEqual(["mode_unknown"]);
  });

  it("rejects a provider outside phase 1, and a provider that is switched off", () => {
    expect(validateRouting({ ...PAYMENT_ROUTING, single: { primary: "creem", fallback: null } })).toContain("provider_not_phase1:creem");
    const off = { ...PAYMENT_PROVIDER_SWITCHES, whop: { enabled: false } };
    expect(validateRouting(PAYMENT_ROUTING, off)).toContain("provider_switched_off:whop");
  });

  it("rejects a fallback equal to the primary", () => {
    const same: PaymentRouting = { ...PAYMENT_ROUTING, single: { primary: "whop", fallback: "whop" }, kyc_passed: BOTH_KYC };
    expect(validateRouting(same)).toContain("provider_listed_twice");
  });

  it("rejects an empty or non-positive distribution, and an empty cascade", () => {
    expect(validateRouting({ ...PAYMENT_ROUTING, mode: "distribute", distribute: { weights: [] } })).toContain("no_providers");
    const zero: PaymentRouting = {
      ...PAYMENT_ROUTING,
      mode: "distribute",
      distribute: { weights: [{ provider: "whop", weight: 0 }] },
    };
    expect(validateRouting(zero)).toContain("distribute_weight_not_positive");
    expect(validateRouting({ ...PAYMENT_ROUTING, mode: "cascade", cascade: { order: [] } })).toContain("no_providers");
  });
});
