// Whop and Polar both sign with Standard Webhooks, so only the body can say which provider sent a delivery.
import { describe, it, expect } from "vitest";
import { whopProvider } from "../src/providers/whop.ts";

describe("whop claimsWebhook: a delivery is Whop's only when its event is the sale event", () => {
  it("claims a payment.succeeded delivery", () => {
    expect(whopProvider.claimsWebhook?.(JSON.stringify({ type: "payment.succeeded", data: {} }))).toBe(true);
  });

  it("does not claim a Polar-shaped order event, even though both use Standard Webhooks headers", () => {
    expect(whopProvider.claimsWebhook?.(JSON.stringify({ type: "order.paid", data: {} }))).toBe(false);
  });

  it("does not claim a body that is not JSON, and does not throw", () => {
    expect(whopProvider.claimsWebhook?.("not json {")).toBe(false);
  });

  it("does not claim a JSON value that is not an object", () => {
    expect(whopProvider.claimsWebhook?.("null")).toBe(false);
    expect(whopProvider.claimsWebhook?.("42")).toBe(false);
  });
});
