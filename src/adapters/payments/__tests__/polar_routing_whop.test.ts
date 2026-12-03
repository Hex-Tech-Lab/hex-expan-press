// Polar and Whop both send Standard Webhooks headers. Polar is tried before Whop in the verifier list, so Polar must
// decline a Whop delivery by its event type, or the Whop sale never reaches the Whop adapter.
import { describe, it, expect } from "vitest";
import { PolarAdapter } from "../polar.adapter";
import { whopProvider } from "../../../../payments/src/providers/whop";
import { LegacyPaymentAdapterWrapper } from "../legacy.adapter";

const STANDARD_HEADERS = {
  "webhook-id": "msg_route_1",
  "webhook-timestamp": "1700000000",
  "webhook-signature": "v1,AAAA",
};

describe("routing: Polar claims only its own event types", () => {
  const polar = new PolarAdapter();

  it("claims a Polar order.paid delivery", () => {
    expect(polar.canHandleWebhook(STANDARD_HEADERS, JSON.stringify({ type: "order.paid", data: {} }))).toBe(true);
  });

  it("claims a Polar refund.created delivery", () => {
    expect(polar.canHandleWebhook(STANDARD_HEADERS, JSON.stringify({ type: "refund.created", data: {} }))).toBe(true);
  });

  it("claims a Polar order.created delivery", () => {
    expect(polar.canHandleWebhook(STANDARD_HEADERS, JSON.stringify({ type: "order.created", data: {} }))).toBe(true);
  });

  it("declines a JSON value that is not an object, and a body with no string type", () => {
    expect(polar.canHandleWebhook(STANDARD_HEADERS, "null")).toBe(false);
    expect(polar.canHandleWebhook(STANDARD_HEADERS, "{}")).toBe(false);
    expect(polar.canHandleWebhook(STANDARD_HEADERS, '{"type":123}')).toBe(false);
  });

  it("declines a Whop payment.succeeded delivery, which carries the same headers", () => {
    expect(polar.canHandleWebhook(STANDARD_HEADERS, JSON.stringify({ type: "payment.succeeded", data: {} }))).toBe(false);
  });

  it("declines a body that is not JSON, and does not throw", () => {
    expect(polar.canHandleWebhook(STANDARD_HEADERS, "not json {")).toBe(false);
  });

  it("declines when the Standard Webhooks headers are missing", () => {
    expect(polar.canHandleWebhook({}, JSON.stringify({ type: "order.paid" }))).toBe(false);
  });

  it("keeps the header-only claim when no body is given, as before", () => {
    expect(polar.canHandleWebhook(STANDARD_HEADERS)).toBe(true);
  });
});

describe("routing: Whop's wrapper needs the signature header, not only the body", () => {
  it("does not claim a Whop-shaped body that arrives without its signature header", () => {
    const body = JSON.stringify({ type: "payment.succeeded", data: {} });
    expect(new LegacyPaymentAdapterWrapper(whopProvider).canHandleWebhook({}, body)).toBe(false);
  });

  it("claims the same body when the signature header is present", () => {
    const body = JSON.stringify({ type: "payment.succeeded", data: {} });
    expect(new LegacyPaymentAdapterWrapper(whopProvider).canHandleWebhook(STANDARD_HEADERS, body)).toBe(true);
  });
});

describe("routing: a Whop sale is claimed by Whop, not Polar", () => {
  it("Whop's wrapper claims payment.succeeded after Polar declines it", () => {
    const body = JSON.stringify({ type: "payment.succeeded", data: {} });
    const adapters = [new PolarAdapter(), new LegacyPaymentAdapterWrapper(whopProvider)];
    const winner = adapters.find((a) => a.canHandleWebhook(STANDARD_HEADERS, body));
    expect(winner?.providerName).toBe("whop");
  });
});
