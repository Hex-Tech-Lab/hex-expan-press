import { afterEach, describe, expect, it, vi } from "vitest";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe("the home page's own address", () => {
  it.each([
    ["https://shop.example.test", "https://shop.example.test/"],
    ["", undefined],
  ])("setting %j gives %j as canonical and og:url", async (setting, address) => {
    vi.stubEnv("NEXT_PUBLIC_SITE_ORIGIN", setting);
    const { metadata } = await import("../app/page");
    expect(metadata.alternates?.canonical).toBe(address);
    expect(metadata.openGraph?.url).toBe(address);
  });
});
