import { afterEach, describe, expect, it, vi } from "vitest";
import { siteOrigin } from "../site.ts";

afterEach(() => vi.unstubAllEnvs());

describe("siteOrigin", () => {
  it.each([
    ["https://site.example.test", "https://site.example.test"],
    [" https://Site.example.test/ ", "https://site.example.test"],
    ["http://localhost:3000", "http://localhost:3000"],
  ])("%j gives %s", (value, origin) => {
    vi.stubEnv("NEXT_PUBLIC_SITE_ORIGIN", value);
    expect(siteOrigin()).toBe(origin);
  });

  it.each([undefined, "", "  ", "site.example.test", "localhost:3000", "https://", "javascript:alert(1)"])("refuses %j", (value) => {
    vi.stubEnv("NEXT_PUBLIC_SITE_ORIGIN", value);
    expect(siteOrigin).toThrow(expect.objectContaining({ name: "SiteOriginMissing" }));
  });

  it("takes only https in production", () => {
    vi.stubEnv("VERCEL_ENV", "production");
    vi.stubEnv("NEXT_PUBLIC_SITE_ORIGIN", "http://site.example.test");
    expect(siteOrigin).toThrow(expect.objectContaining({ name: "SiteOriginMissing" }));
    vi.stubEnv("NEXT_PUBLIC_SITE_ORIGIN", "https://site.example.test");
    expect(siteOrigin()).toBe("https://site.example.test");
  });
});
