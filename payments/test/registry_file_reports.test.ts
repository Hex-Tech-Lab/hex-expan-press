import { beforeEach, describe, expect, it, vi } from "vitest";

// readRegistryResult reads the settings files through node:fs. The file system is mocked so each case
// controls what the registry finds in the settings directories, without touching disk.
const fs = vi.hoisted(() => ({ existsSync: vi.fn(() => false), readFileSync: vi.fn(() => "") }));
vi.mock("node:fs", async (importOriginal) => ({ ...(await importOriginal<typeof import("node:fs")>()), ...fs }));

vi.mock("@sentry/core", () => ({ captureMessage: vi.fn() }));

import {
  parsePaymentProviders,
  readRegistryResult,
  registryInvalidFaults,
  resetRegistryInvalidFaultsForTest,
} from "../src/settings_registry";

beforeEach(() => {
  resetRegistryInvalidFaultsForTest();
  fs.existsSync.mockReset();
  fs.readFileSync.mockReset();
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("readRegistryResult: file-level problems", () => {
  it("a file whose JSON is not an object is invalid and recorded as a fault", () => {
    fs.existsSync.mockReturnValue(true);
    fs.readFileSync.mockReturnValue("[1]");
    expect(readRegistryResult("global.json")).toEqual({ kind: "invalid" });
    expect(registryInvalidFaults().some((f) => f.includes("is not a JSON object"))).toBe(true);
  });

  it("a file that is not valid JSON is invalid and recorded as a fault", () => {
    fs.existsSync.mockReturnValue(true);
    fs.readFileSync.mockReturnValue("{");
    expect(readRegistryResult("global.json")).toEqual({ kind: "invalid" });
    expect(registryInvalidFaults().some((f) => f.includes("unreadable/invalid JSON"))).toBe(true);
  });

  it("a missing file is reported as missing and is not a fault", () => {
    fs.existsSync.mockReturnValue(false);
    expect(readRegistryResult("global.json")).toEqual({ kind: "missing" });
    expect(registryInvalidFaults()).toEqual([]);
  });
});

describe("parsePaymentProviders: problems reach Sentry and the fault list", () => {
  it("a non-object provider entry is recorded as a fault", () => {
    parsePaymentProviders({ paypal: "bad" });
    expect(registryInvalidFaults()).toEqual(expect.arrayContaining([expect.stringContaining("providers.json: 'paypal'")]));
  });

  it("a provider whose enabled flag is not a boolean is recorded as a fault and switched off", () => {
    const out = parsePaymentProviders({ paypal: { enabled: "yes" } });
    expect(out.paypal.enabled).toBe(false);
    expect(registryInvalidFaults()).toEqual(expect.arrayContaining([expect.stringContaining("'paypal.enabled'")]));
  });
});
