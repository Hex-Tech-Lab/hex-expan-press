import { beforeEach, describe, expect, it, vi } from "vitest";

const captureException = vi.hoisted(() => vi.fn());
vi.mock("@sentry/node", () => ({ captureException }));

import { reportPaymentFault } from "../src/fault_reporter.ts";

describe("reportPaymentFault", () => {
  beforeEach(() => {
    captureException.mockReset();
    vi.restoreAllMocks();
  });

  it("writes an error line and captures at level error with the area tag by default", () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const err = new TypeError("boom");

    reportPaymentFault(err, { area: "whop.verify", tags: { step: "x" }, extra: { saleId: "s1" } });

    expect(errorSpy).toHaveBeenCalledWith("[whop.verify] TypeError: boom");
    expect(warnSpy).not.toHaveBeenCalled();
    expect(captureException).toHaveBeenCalledWith(err, {
      level: "error",
      tags: { area: "whop.verify", step: "x" },
      extra: { saleId: "s1" },
    });
  });

  it("uses console.warn and level warning when asked", () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    reportPaymentFault("plain string", { area: "whop.refused", level: "warning" });

    expect(warnSpy).toHaveBeenCalledWith("[whop.refused] non-Error: plain string");
    expect(errorSpy).not.toHaveBeenCalled();
    expect(captureException).toHaveBeenCalledWith("plain string", {
      level: "warning",
      tags: { area: "whop.refused" },
      extra: undefined,
    });
  });

  it("never throws when Sentry capture fails, and logs its own failure", () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    captureException.mockImplementation(() => {
      throw new RangeError("sentry down");
    });

    expect(() => reportPaymentFault(new Error("x"), { area: "a" })).not.toThrow();
    expect(errorSpy).toHaveBeenCalledWith("[fault_reporter] failed to report a payment fault", "RangeError");
  });
});
