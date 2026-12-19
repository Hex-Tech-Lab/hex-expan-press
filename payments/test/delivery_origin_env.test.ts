import { afterEach, describe, expect, it, vi } from "vitest";

// Audit H7 (2026-12-19): the sandbox deployment points buyer links at its own host, and is reported if it would send the live one.
afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

async function originWith(env: Record<string, string>): Promise<string> {
  for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v);
  vi.resetModules();
  const { GLOBAL } = await import("../src/settings_registry");
  return GLOBAL.delivery.download_origin;
}

describe("delivery.download_origin per deployment", () => {
  it("takes DELIVERY_DOWNLOAD_ORIGIN over the settings value", async () => {
    expect(await originWith({ DELIVERY_DOWNLOAD_ORIGIN: "https://hex-pay-sandbox.vercel.app" })).toBe("https://hex-pay-sandbox.vercel.app");
  });

  it("ignores an origin with a path and keeps the settings value", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await originWith({ DELIVERY_DOWNLOAD_ORIGIN: "https://evil.example/path" })).toBe("https://expanpress.com");
    expect(errors.mock.calls.flat().join(" ")).toContain("DELIVERY_DOWNLOAD_ORIGIN is not an https origin");
  });

  it("reports a sandbox deployment that still sends the live origin", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await originWith({ PAYMENTS_SANDBOX_DATABASE_REF: "wmagphohfsbjolssqctf" })).toBe("https://expanpress.com");
    expect(errors.mock.calls.flat().join(" ")).toContain("sandbox deployment sends buyers the live download origin");
  });
});
