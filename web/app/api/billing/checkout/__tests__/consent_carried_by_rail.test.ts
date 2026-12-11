import { describe, expect, it } from "vitest";
import { consentCarriedByRail } from "../checkout-helpers";

// A consent given at checkout must reach the sale. The helper says which rails' links carry the flag; the route also counts the
// Paddle overlay (per request) and reports the loss for the rest.
describe("consentCarriedByRail", () => {
  it("is false for Paddle's redirect link, which documents no consent parameter (the overlay is decided per request in the route)", () => {
    expect(consentCarriedByRail("paddle")).toBe(false);
  });

  it("is false for a prototype name, which is not a provider", () => {
    expect(consentCarriedByRail("constructor")).toBe(false);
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
