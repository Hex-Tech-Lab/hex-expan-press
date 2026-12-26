import { describe, expect, it, vi } from "vitest";
const report = vi.hoisted(() => vi.fn());
vi.mock("../../../../../../payments/src/fault_reporter", () => ({ reportPaymentFault: report }));
import { GLOBAL } from "../../../../../../payments/src/settings_registry";
import {
  noActiveRailResponse,
  productNotFound,
  retryAfterUnavailable,
  transientLookupUnavailable,
} from "../checkout-helpers";

describe("billing/checkout HTTP response helpers", () => {
  it("retryAfterUnavailable returns 503 with Retry-After and error payload", async () => {
    const res = retryAfterUnavailable("Try again shortly", "custom_code", 42);
    expect(res.status).toBe(503);
    expect(res.headers.get("retry-after")).toBe("42");
    expect(await res.json()).toEqual({ ok: false, error: "Try again shortly", code: "custom_code" });
  });

  it("transientLookupUnavailable returns 503 lookup_unavailable with checkout_db_retry_after_seconds", async () => {
    const res = transientLookupUnavailable();
    expect(res.status).toBe(503);
    expect(res.headers.get("retry-after")).toBe(String(GLOBAL.payments.checkout_db_retry_after_seconds));
    expect(await res.json()).toEqual({
      ok: false,
      error: "Checkout is temporarily unavailable. Please try again shortly.",
      code: "lookup_unavailable",
    });
  });

  it("noActiveRailResponse returns 503 no_active_rail with checkout_no_rail_retry_after_seconds", async () => {
    const res = noActiveRailResponse();
    expect(res.status).toBe(503);
    expect(res.headers.get("retry-after")).toBe(String(GLOBAL.payments.checkout_no_rail_retry_after_seconds));
    expect(await res.json()).toEqual({
      ok: false,
      error: "Checkout is temporarily unavailable. No payment rail is accepting orders.",
      code: "no_active_rail",
    });
  });

  it("productNotFound reports a warning once and returns 404 product_not_found", async () => {
    report.mockClear();
    const lookup = productNotFound("creator/missing-book");
    expect("response" in lookup).toBe(true);
    if (!("response" in lookup)) throw new Error("expected response");
    expect(lookup.response.status).toBe(404);
    expect(await lookup.response.json()).toEqual({
      ok: false,
      error: "Product not found",
      code: "product_not_found",
    });
    expect(report).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ message: expect.stringContaining("creator/missing-book") }),
      { area: "billing.checkout", level: "warning", tags: { path: "product_not_found" } },
    );
  });
});
