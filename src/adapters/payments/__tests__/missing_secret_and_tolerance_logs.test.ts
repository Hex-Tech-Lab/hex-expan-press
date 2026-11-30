// Silent-failure audit (2026-11-29): a missing webhook secret refuses every delivery of that provider, so each adapter
// must log the cause, not just answer 500. Polar also refuses, loudly, a replay tolerance above the SDK's fixed bound.
import { describe, it, expect, vi, afterEach } from "vitest";
import { CreemAdapter } from "../creem.adapter.ts";
import { PaddleAdapter } from "../paddle.adapter.ts";
import { PolarAdapter } from "../polar.adapter.ts";
import { GLOBAL } from "../../../../payments/src/settings_registry.ts";

describe("missing webhook secret is logged and refused (500, retryable)", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("Creem", async () => {
    vi.stubEnv("CREEM_WEBHOOK_SECRET", "");
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await new CreemAdapter().parseAndValidateWebhook({}, "{}");
    expect(res.isValid).toBe(false);
    expect((res as { httpStatus?: number }).httpStatus).toBe(500);
    expect(errorSpy.mock.calls.some((c: unknown[]) => /\[creem-adapter\] CREEM_WEBHOOK_SECRET is not set/.test(String(c[0])))).toBe(true);
  });

  it("Paddle", async () => {
    vi.stubEnv("PADDLE_WEBHOOK_SECRET", "");
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await new PaddleAdapter().parseAndValidateWebhook({}, "{}");
    expect(res.isValid).toBe(false);
    expect((res as { httpStatus?: number }).httpStatus).toBe(500);
    expect(errorSpy.mock.calls.some((c: unknown[]) => /\[paddle-adapter\] PADDLE_WEBHOOK_SECRET is not set/.test(String(c[0])))).toBe(true);
  });
});

describe("Polar replay tolerance above the SDK bound is refused loudly", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("refuses with 500 and names the setting when the registry SDK bound is lower than the tolerance", async () => {
    // The adapter reads the tolerance at import (300 here); lower the SDK ceiling below it for this case only.
    const original = GLOBAL.payments.polar_sdk_max_webhook_tolerance_seconds;
    (GLOBAL.payments as { polar_sdk_max_webhook_tolerance_seconds: number }).polar_sdk_max_webhook_tolerance_seconds = 200;
    try {
      vi.stubEnv("POLAR_WEBHOOK_SECRET", "polar-bound-test-key");
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const body = "{}";
      const ts = Math.floor(Date.now() / 1000).toString();
      const res = await new PolarAdapter().parseAndValidateWebhook(
        { "webhook-id": "whid_b", "webhook-timestamp": ts, "webhook-signature": "v1,AAAA" },
        body,
      );
      expect(res.isValid).toBe(false);
      expect((res as { httpStatus?: number }).httpStatus).toBe(500);
      expect(errorSpy.mock.calls.some((c: unknown[]) => /webhook_tolerance_seconds=300 is above the Polar SDK bound 200/.test(String(c[0])))).toBe(true);
    } finally {
      (GLOBAL.payments as { polar_sdk_max_webhook_tolerance_seconds: number }).polar_sdk_max_webhook_tolerance_seconds = original;
    }
  });
});
