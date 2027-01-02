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

  it("keeps the canonical area tag when a caller also passes a tag named area (cubic P3, PR 170)", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    reportPaymentFault(new Error("x"), { area: "billing.checkout", tags: { area: "spoofed", path: "p" } });
    expect(captureException.mock.lastCall?.[1]).toMatchObject({ tags: { area: "billing.checkout", path: "p" } });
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

  it.each(["error", "warning"] as const)("does not throw at level %s when the console and Sentry both throw", (level) => {
    const consoleDown = () => {
      throw new Error("console down");
    };
    vi.spyOn(console, "error").mockImplementation(consoleDown);
    vi.spyOn(console, "warn").mockImplementation(consoleDown);
    captureException.mockImplementation(() => {
      throw new RangeError("sentry down");
    });
    expect(() => reportPaymentFault(new Error("x"), { area: "a", level })).not.toThrow();
  });

  it("still sends the fault, and its own failure, to Sentry when only the console throws", () => {
    const consoleDown = new Error("console down");
    vi.spyOn(console, "error").mockImplementation(() => {
      throw consoleDown;
    });
    const fault = new Error("x");
    expect(() => reportPaymentFault(fault, { area: "a" })).not.toThrow();
    expect(captureException.mock.calls).toEqual([
      [consoleDown, { level: "error", tags: { area: "fault_reporter", original_area: "a" } }],
      [fault, { level: "error", tags: { area: "a" }, extra: undefined }],
    ]);
  });

  it("sends the reporter's own failure to Sentry when only the first capture fails", () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const sentryDown = new RangeError("sentry down");
    captureException.mockImplementationOnce(() => {
      throw sentryDown;
    });

    expect(() => reportPaymentFault(new Error("x"), { area: "a" })).not.toThrow();
    expect(captureException).toHaveBeenLastCalledWith(sentryDown, { level: "error", tags: { area: "fault_reporter", original_area: "a" } });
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
    expect(captureException).toHaveBeenLastCalledWith(sent, { level: "error", tags: { area: "fault_reporter", original_area: "a" } });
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

  it("no e-sign (B2B) file imports anything under payments/, however the specifier is written", async () => {
    const { readFileSync, readdirSync, statSync } = await import("node:fs");
    const { dirname, join, relative, resolve, sep } = await import("node:path");
    const root = new URL("../../", import.meta.url).pathname;
    const paymentsDir = resolve(root, "payments");
    const walk = (dir: string): string[] =>
      readdirSync(dir).flatMap((name) => {
        const full = join(dir, name);
        return statSync(full).isDirectory() ? walk(full) : [full];
      });
    // By the path inside the repo: the folder a checkout sits in must not count.
    const isEsign = (file: string): boolean => /esign/i.test(relative(root, file));
    // Whole-directory scope for the creator consent surface (every file, tests included), and name-based scope for the e-sign
    // surface elsewhere under web/ and src/. A Set removes a file reached by two roots.
    const esignFiles = [
      ...new Set([
        ...walk(join(root, "src/adapters/esign")),
        ...walk(join(root, "web/app/api/esign")),
        ...walk(join(root, "web/app/creator/consents")),
        // The consent pages reach the settings through this helper.
        join(root, "web/src/lib/creator-contact.ts"),
        // The database side of the signing path.
        join(root, "web/src/lib/record-consent.ts"),
        join(root, "src/adapters/database/supabase.adapter.ts"),
        ...walk(join(root, "src/use_cases")).filter((f) => isEsign(f)),
        ...walk(join(root, "web/app")).filter((f) => isEsign(f)),
        ...walk(join(root, "web/src")).filter((f) => isEsign(f)),
      ]),
    ].filter((f) => /\.(ts|tsx)$/.test(f));
    // Every module specifier: static import and export-from, side-effect import, dynamic import(), and require().
    const specifierPattern = /\bfrom\s*["'`]([^"'`]+)["'`]|\bimport\s*\(\s*["'`]([^"'`]+)["'`]\s*\)|\bimport\s+["'`]([^"'`]+)["'`]|\brequire\s*\(\s*["'`]([^"'`]+)["'`]\s*\)/g;
    // Resolve a specifier to a path: relative to the file, the web/ alias (@/* in web/tsconfig.json), or the repo root for any other bare name.
    const resolveSpecifier = (file: string, spec: string): string => {
      if (spec.startsWith(".")) return resolve(dirname(file), spec);
      if (spec.startsWith("@/")) return resolve(root, "web", spec.slice(2));
      return resolve(root, spec);
    };
    const underPayments = (target: string): boolean => target === paymentsDir || target.startsWith(paymentsDir + sep);
    const offenders: string[] = [];
    for (const file of esignFiles) {
      for (const match of readFileSync(file, "utf8").matchAll(specifierPattern)) {
        const spec = match[1] ?? match[2] ?? match[3] ?? match[4];
        if (underPayments(resolveSpecifier(file, spec))) offenders.push(`${relative(root, file)} -> ${spec}`);
      }
    }
    // Known, pre-existing B2B/B2C violations (e-sign reaching into payments/). They are scheduled for the KYC wave and are not fixed here.
    // The list is a ratchet: a new offender fails the test, and so does a stale entry once its import is removed.
    const KNOWN_PRE_EXISTING_OFFENDERS = [
      "src/use_cases/__tests__/process_esign_webhook.gate.test.ts -> ../../../payments/src/settings_registry.ts",
      "src/use_cases/create_esign_envelope.ts -> ../../payments/src/supabase_admin.ts",
      "src/use_cases/create_esign_envelope.ts -> ../../payments/src/settings_registry.ts",
      "src/use_cases/complete_esign_envelope.ts -> ../../payments/src/settings_registry.ts",
      // KYC wave W1-33: the creator consent pages and actions read GLOBAL from the B2C settings registry. Pinned here; the wave removes them.
      "web/app/creator/consents/actions.ts -> ../../../../payments/src/settings_registry.ts",
      "web/app/creator/consents/page.tsx -> ../../../../payments/src/settings_registry",
      "web/src/lib/creator-contact.ts -> ../../../payments/src/settings_registry.ts",
      // getSupabaseAdmin is the one place that makes a service-role client (AGENTS.md). It leaves payments/ together with its users.
      "web/src/lib/record-consent.ts -> ../../../payments/src/supabase_admin",
      "src/adapters/database/supabase.adapter.ts -> ../../../payments/src/supabase_admin.ts",
    ];
    expect([...offenders].sort()).toEqual([...KNOWN_PRE_EXISTING_OFFENDERS].sort());
  });
});
