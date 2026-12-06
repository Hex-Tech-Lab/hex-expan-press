// The shared billing webhook endpoint is retired. Every delivery to it is refused with 410 Gone, processed by nothing, and
// reported to Sentry with a coarse provider hint, so a provider still pointed here is visible rather than silent.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type { NextRequest } from "next/server";

const sentry = vi.hoisted(() => ({ captureException: vi.fn() }));
vi.mock("@sentry/nextjs", () => ({ captureException: sentry.captureException }));

import { POST } from "../route";

const URL_ = "http://localhost:3000/api/billing/webhook";
const asNextRequest = (req: Request): NextRequest => req as unknown as NextRequest;

describe("retired shared billing webhook endpoint", () => {
  beforeEach(() => {
    sentry.captureException.mockClear();
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => vi.restoreAllMocks());

  it("answers 410 Gone to a Paddle-signed delivery, reports the hit, and never reads the body", async () => {
    const res = await POST(
      asNextRequest(
        new Request(URL_, {
          method: "POST",
          headers: { "content-type": "application/json", "paddle-signature": "ts=1700000000;h1=deadbeef" },
          body: JSON.stringify({ event_type: "transaction.completed", data: { customer_email: "buyer@example.com" } }),
        }),
      ),
    );
    expect(res.status).toBe(410);
    expect(await res.json()).toEqual({ ok: false, error: "Gone" });
    expect(sentry.captureException).toHaveBeenCalledTimes(1);
    expect(sentry.captureException).toHaveBeenCalledWith(
      expect.any(Error),
      { tags: { surface: "billing_webhook", reason: "shared_route_retired", provider_hint: "paddle" } },
    );
    // The buyer email in the body never reaches the log or Sentry.
    const logged = JSON.stringify(vi.mocked(console.error).mock.calls) + JSON.stringify(sentry.captureException.mock.calls);
    expect(logged).not.toContain("buyer@example.com");
  });

  it("answers 410 Gone to an unsigned delivery with provider hint unknown", async () => {
    const res = await POST(asNextRequest(new Request(URL_, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })));
    expect(res.status).toBe(410);
    expect(sentry.captureException).toHaveBeenCalledWith(
      expect.any(Error),
      { tags: { surface: "billing_webhook", reason: "shared_route_retired", provider_hint: "unknown" } },
    );
  });
});
