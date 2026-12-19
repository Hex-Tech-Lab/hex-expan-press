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

  it("rejects a malformed host such as https://- and keeps the settings value", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await originWith({ DELIVERY_DOWNLOAD_ORIGIN: "https://-" })).toBe("https://expanpress.com");
    expect(await originWith({ DELIVERY_DOWNLOAD_ORIGIN: "https://a..b" })).toBe("https://expanpress.com");
    expect(errors.mock.calls.flat().join(" ")).toContain("DELIVERY_DOWNLOAD_ORIGIN is not an https origin");
  });

  it("lowercases the override and still reports the live host on a sandbox when only its case differs", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await originWith({ DELIVERY_DOWNLOAD_ORIGIN: "https://EXPANPRESS.COM", PAYMENTS_SANDBOX_DATABASE_REF: "wmagphohfsbjolssqctf" })).toBe(
      "https://expanpress.com",
    );
    expect(errors.mock.calls.flat().join(" ")).toContain("sandbox deployment sends buyers the live download origin");
  });

  it("reports a settings origin of HTTPS://EXPANPRESS.COM on a sandbox, since scheme and host are case-insensitive", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const { loadDeliverySection } = await import("../src/settings_registry");
    loadDeliverySection({ download_origin: "HTTPS://EXPANPRESS.COM" }, "wmagphohfsbjolssqctf");
    expect(errors.mock.calls.flat().join(" ")).toContain("sandbox deployment sends buyers the live download origin");
  });

  it("applies the override and the sandbox check with no global.json delivery section, using the settings sandbox ref", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const { loadDeliverySection } = await import("../src/settings_registry");
    expect(loadDeliverySection(undefined, "wmagphohfsbjolssqctf").download_origin).toBe("https://expanpress.com");
    expect(errors.mock.calls.flat().join(" ")).toContain("sandbox deployment sends buyers the live download origin");
    vi.stubEnv("DELIVERY_DOWNLOAD_ORIGIN", "https://hex-pay-sandbox.vercel.app");
    expect(loadDeliverySection(undefined, "wmagphohfsbjolssqctf").download_origin).toBe("https://hex-pay-sandbox.vercel.app");
  });
});
