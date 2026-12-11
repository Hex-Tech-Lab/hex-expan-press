import { describe, expect, it } from "vitest";
import { consentCarriedByRail } from "../checkout-helpers";

// A consent given at checkout must reach the sale. The helper says which rails can carry it; the route reports a loss for the rest.
describe("consentCarriedByRail", () => {
  it("is true for the Paddle overlay, which sends consent as custom_data", () => {
    expect(consentCarriedByRail("paddle")).toBe(true);
  });

  it("is true for a rail whose checkout link carries the consent metadata flag (Creem)", () => {
    expect(consentCarriedByRail("creem")).toBe(true);
  });

  it("is false for Whop, whose checkout link and adapter carry no consent (the loss the route reports)", () => {
    expect(consentCarriedByRail("whop")).toBe(false);
  });

  it("is false for a provider the registry does not know", () => {
    expect(consentCarriedByRail("no_such_provider")).toBe(false);
  });
});
