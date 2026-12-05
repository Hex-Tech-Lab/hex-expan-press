// The Whop route (/api/billing/webhook/whop) names its provider by URL and offers the request to the Whop connector alone.
// Identity is then established by that connector's signature check, not by searching every connector.
import { describe, it, expect } from "vitest";
import { routeVerifiers } from "../verifiers";
import { PAYMENT_PROVIDERS } from "../../../../../../payments/src/settings_registry";
import { WhopAdapter } from "../../../../../../src/adapters/payments/whop.adapter";

describe("per-provider route: whop", () => {
  it("offers the request to the Whop connector alone while Whop is switched on", () => {
    const providers = { ...PAYMENT_PROVIDERS, whop: { ...PAYMENT_PROVIDERS.whop, enabled: true } };
    const { routable, switchedOff } = routeVerifiers("whop", providers);
    expect(routable.map((a) => a.providerName)).toEqual(["whop"]);
    expect(switchedOff).toEqual([]);
  });

  it("records a signed Whop delivery for review, never for processing, while Whop is switched off", () => {
    const providers = { ...PAYMENT_PROVIDERS, whop: { ...PAYMENT_PROVIDERS.whop, enabled: false } };
    const { routable, switchedOff } = routeVerifiers("whop", providers);
    expect(routable).toEqual([]);
    expect(switchedOff.map((a) => a.providerName)).toEqual(["whop"]);
  });

  it("offers nothing for a route no provider owns", () => {
    expect(routeVerifiers("no-such-route")).toEqual({ routable: [], switchedOff: [] });
  });

  it("the registry route for Whop is the path segment this route file lives under", () => {
    expect(PAYMENT_PROVIDERS.whop.route).toBe("whop");
  });

  it("keeps Paddle off in the inline defaults: nothing is routable on its route", () => {
    expect(PAYMENT_PROVIDERS.paddle.enabled).toBe(false);
    expect(routeVerifiers("paddle").routable).toEqual([]);
  });

  it("the Whop connector refuses a delivery signed for another provider (negative check)", () => {
    const whop = new WhopAdapter();
    const paddleHeaders = { "paddle-signature": "ts=1700000000;h1=deadbeef" };
    expect(whop.canHandleWebhook(paddleHeaders, '{"type":"transaction.completed"}')).toBe(false);
  });
});
