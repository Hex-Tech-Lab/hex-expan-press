// Polar and Whop both send Standard Webhooks headers.
// Since ADR 0069 item 6 the endpoint picks the provider (its URL) and that provider's secret verifies the delivery, so
// canHandleWebhook accepts any signed JSON object with a string type. Non-sale events are ignored after verification.
import { describe, it, expect, vi } from "vitest";
import { PolarAdapter } from "../polar.adapter";
import { WhopAdapter } from "../whop.adapter";

// Use the inline registry defaults, not a local data/settings/providers.json. A providers file that omits a rail
// makes the rail's tests fail for a reason unrelated to the code under test, so the expected rails are fixed on every machine.
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, existsSync: () => false };
});

const STANDARD_HEADERS = {
  "webhook-id": "msg_route_1",
  "webhook-timestamp": "1700000000",
  "webhook-signature": "v1,AAAA",
};

describe("ADR 0069 claim: Polar accepts any signed JSON object with a string type", () => {
  const polar = new PolarAdapter();

  it("claims Polar sale and refund deliveries", () => {
    expect(polar.canHandleWebhook(STANDARD_HEADERS, JSON.stringify({ type: "order.paid", data: {} }))).toBe(true);
    expect(polar.canHandleWebhook(STANDARD_HEADERS, JSON.stringify({ type: "refund.created", data: {} }))).toBe(true);
    expect(polar.canHandleWebhook(STANDARD_HEADERS, JSON.stringify({ type: "order.created", data: {} }))).toBe(true);
  });

  it("claims any other string type so signed non-sale deliveries reach signature verification", () => {
    expect(polar.canHandleWebhook(STANDARD_HEADERS, JSON.stringify({ type: "subscription.created", data: {} }))).toBe(true);
    expect(polar.canHandleWebhook(STANDARD_HEADERS, JSON.stringify({ type: "payment.succeeded", data: {} }))).toBe(true);
  });

  it("declines a JSON value that is not an object, and a body with no string type", () => {
    expect(polar.canHandleWebhook(STANDARD_HEADERS, "null")).toBe(false);
    expect(polar.canHandleWebhook(STANDARD_HEADERS, "[]")).toBe(false);
    expect(polar.canHandleWebhook(STANDARD_HEADERS, "{}")).toBe(false);
    expect(polar.canHandleWebhook(STANDARD_HEADERS, '{"type":123}')).toBe(false);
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

describe("ADR 0069 claim: WhopAdapter accepts any signed JSON object with a string type", () => {
  it("does not claim a Whop-shaped body that arrives without its signature header", () => {
    const body = JSON.stringify({ type: "payment.succeeded", data: {} });
    expect(new WhopAdapter().canHandleWebhook({}, body)).toBe(false);
  });

  it("claims sale, refund, and non-sale string types when the signature header is present", () => {
    const whop = new WhopAdapter();
    expect(whop.canHandleWebhook(STANDARD_HEADERS, JSON.stringify({ type: "payment.succeeded", data: {} }))).toBe(true);
    expect(whop.canHandleWebhook(STANDARD_HEADERS, JSON.stringify({ type: "membership.went_valid", data: {} }))).toBe(true);
  });
});
