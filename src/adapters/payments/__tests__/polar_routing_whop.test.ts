// Polar and Whop both send Standard Webhooks headers, and both claim refund.created from the event type alone.
// Since ADR 0069 the endpoint picks the provider (its URL) and that provider's secret verifies the delivery, so the
// claim is a shape check on one adapter. It no longer selects a provider. The tests below pin the claim shapes.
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

describe("routing: WhopAdapter needs the signature header, not only the body", () => {
  it("does not claim a Whop-shaped body that arrives without its signature header", () => {
    const body = JSON.stringify({ type: "payment.succeeded", data: {} });
    expect(new WhopAdapter().canHandleWebhook({}, body)).toBe(false);
  });

  it("claims the same body when the signature header is present", () => {
    const body = JSON.stringify({ type: "payment.succeeded", data: {} });
    expect(new WhopAdapter().canHandleWebhook(STANDARD_HEADERS, body)).toBe(true);
  });
});

describe("routing: a Whop sale is claimed by Whop, not Polar", () => {
  it("WhopAdapter claims payment.succeeded after Polar declines it", () => {
    const body = JSON.stringify({ type: "payment.succeeded", data: {} });
    const adapters = [new PolarAdapter(), new WhopAdapter()];
    const winner = adapters.find((a) => a.canHandleWebhook(STANDARD_HEADERS, body));
    expect(winner?.providerName).toBe("whop");
  });
});
