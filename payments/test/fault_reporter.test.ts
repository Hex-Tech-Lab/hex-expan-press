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

  it("does not throw when Sentry also fails on the reporter's own failure, and the console line names it", () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    captureException.mockImplementation(() => {
      throw new RangeError("sentry down");
    });

    expect(() => reportPaymentFault(new Error("x"), { area: "a" })).not.toThrow();
    expect(errorSpy).toHaveBeenCalledWith("[fault_reporter] failed to report a payment fault", "RangeError");
    expect(errorSpy).toHaveBeenCalledWith("[fault_reporter] Sentry also failed to capture the reporter failure", "RangeError");
  });

  it("sends the reporter's own failure to Sentry when only the first capture fails", () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const sentryDown = new RangeError("sentry down");
    captureException.mockImplementationOnce(() => {
      throw sentryDown;
    });

    expect(() => reportPaymentFault(new Error("x"), { area: "a" })).not.toThrow();
    expect(captureException).toHaveBeenLastCalledWith(sentryDown, { level: "error", tags: { area: "fault_reporter" } });
    expect(errorSpy).toHaveBeenCalledWith("[fault_reporter] failed to report a payment fault", "RangeError");
  });

  it("wraps a non-Error reporter failure in an Error before sending it to Sentry", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    captureException.mockImplementationOnce(() => {
      throw "sentry string failure";
    });

    expect(() => reportPaymentFault(new Error("x"), { area: "a" })).not.toThrow();
    const sent = captureException.mock.lastCall?.[0];
    expect(sent).toBeInstanceOf(Error);
    expect((sent as Error).message).toBe("sentry string failure");
    expect(captureException).toHaveBeenLastCalledWith(sent, { level: "error", tags: { area: "fault_reporter" } });
  });
});

// The reporter implementation lives in the neutral shared module, so the B2B e-sign side can use it without importing payments/.
// payments/src/fault_reporter.ts is a thin re-export: B2C callers keep their import path and get the same function object.
describe("fault reporter location (shared module, B2B boundary)", () => {
  it("payments/src/fault_reporter re-exports the shared implementation unchanged", async () => {
    const shared = await import("../../src/infrastructure/fault_reporter.ts");
    const payments = await import("../src/fault_reporter.ts");
    expect(payments.reportPaymentFault).toBe(shared.reportPaymentFault);
  });

  it("no e-sign (B2B) file imports the payments fault reporter", async () => {
    const { readFileSync, readdirSync, statSync } = await import("node:fs");
    const { join, relative } = await import("node:path");
    const root = new URL("../../", import.meta.url).pathname;
    const walk = (dir: string): string[] =>
      readdirSync(dir).flatMap((name) => {
        const full = join(dir, name);
        return statSync(full).isDirectory() ? walk(full) : [full];
      });
    const esignFiles = [
      ...walk(join(root, "src/adapters/esign")),
      ...walk(join(root, "web/app/api/esign")),
      ...walk(join(root, "src/use_cases")).filter((f) => /esign/i.test(f)),
    ].filter((f) => /\.(ts|tsx)$/.test(f));
    const offenders = esignFiles.filter((f) => /payments\/src\/fault_reporter/.test(readFileSync(f, "utf8")));
    expect(offenders.map((f) => relative(root, f))).toEqual([]);
  });
});
