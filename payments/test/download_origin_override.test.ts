import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_GLOBAL, downloadOriginOverride, loadDeliverySection } from "../src/settings_registry.ts";

const ENV_KEYS = ["DELIVERY_DOWNLOAD_ORIGIN", "VERCEL_ENV", "NODE_ENV"] as const;
// A preview host must carry this team's suffix (hex-expan-press[-branch]-techhypexps-projects.vercel.app).
const PREVIEW = "https://hex-expan-press-git-test-techhypexps-projects.vercel.app";
let saved: Record<string, string | undefined> = {};

beforeEach(() => {
  saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  vi.restoreAllMocks();
});

describe("DELIVERY_DOWNLOAD_ORIGIN override (fail closed)", () => {
  it("applies the team-scoped preview origin on a Vercel preview build", () => {
    // Vercel preview builds run with NODE_ENV=production; the gate keys on VERCEL_ENV.
    process.env.NODE_ENV = "production";
    process.env.VERCEL_ENV = "preview";
    process.env.DELIVERY_DOWNLOAD_ORIGIN = PREVIEW;
    expect(loadDeliverySection(undefined).download_origin).toBe(PREVIEW);
  });

  it("accepts the test host https://pay-test.expanpress.com on a Vercel preview build only", () => {
    process.env.VERCEL_ENV = "preview";
    expect(downloadOriginOverride("https://pay-test.expanpress.com")).toBe("https://pay-test.expanpress.com");
    process.env.VERCEL_ENV = "production";
    expect(downloadOriginOverride("https://pay-test.expanpress.com")).toBeNull();
  });

  it("env value beats a file value, on a preview build", () => {
    process.env.VERCEL_ENV = "preview";
    process.env.DELIVERY_DOWNLOAD_ORIGIN = PREVIEW;
    expect(loadDeliverySection({ download_origin: "https://mail.expanpress.com" }).download_origin).toBe(PREVIEW);
  });

  it("refuses on Vercel production and falls back to the registry default", () => {
    process.env.VERCEL_ENV = "production";
    process.env.NODE_ENV = "production";
    process.env.DELIVERY_DOWNLOAD_ORIGIN = PREVIEW;
    expect(loadDeliverySection(undefined).download_origin).toBe(DEFAULT_GLOBAL.delivery.download_origin);
  });

  it("refuses when both VERCEL_ENV and NODE_ENV are unset (fail closed, not open)", () => {
    delete process.env.VERCEL_ENV;
    delete process.env.NODE_ENV;
    expect(downloadOriginOverride(PREVIEW)).toBeNull();
  });

  it("refuses when NODE_ENV is production and VERCEL_ENV is unset", () => {
    delete process.env.VERCEL_ENV;
    process.env.NODE_ENV = "production";
    expect(downloadOriginOverride(PREVIEW)).toBeNull();
  });

  it.each([
    ["plain http", "http://hex-expan-press-git-test-techhypexps-projects.vercel.app"],
    ["a path", `${PREVIEW}/books`],
    ["a query", `${PREVIEW}/?x=1`],
    ["a fragment", `${PREVIEW}/#x`],
    ["an explicit non-443 port", "https://test.expanpress.com:8443"],
    ["user credentials", "https://user:pass@test.expanpress.com"],
    ["a squatted project name without the team suffix", "https://hex-expan-press-git-main.vercel.app"],
    ["a project name with a suffix after the team", "https://hex-expan-press-x-techhypexps-projects.vercel.app.evil.test"],
    ["a vercel.app host outside the project", "https://some-other-app.vercel.app"],
    ["a bare vercel.app", "https://vercel.app"],
    ["a non-allowlisted host", "https://evil.example.com"],
    ["a suffix-spoofed host", "https://expanpress.com.evil.test"],
    ["the bare production alias of the project", "https://hex-expan-press-techhypexps-projects.vercel.app"],
    ["a look-alike project name with the team suffix", "https://hex-expan-press-evil-techhypexps-projects.vercel.app"],
    ["a branch alias with a trailing label", "https://hex-expan-press-git-test-techhypexps-projects.vercel.app.evil.test"],
    ["the production apex", "https://expanpress.com"],
    ["the www host", "https://www.expanpress.com"],
    ["the checkout host", "https://pay.expanpress.com"],
    ["a delivery host", "https://go.expanpress.com"],
    ["a test subdomain of expanpress.com", "https://test.expanpress.com"],
    ["not a URL", "not a url"],
  ])("refuses %s", (_label, origin) => {
    process.env.VERCEL_ENV = "preview";
    expect(downloadOriginOverride(origin)).toBeNull();
  });

  it("refuses a production host on a test build too (NODE_ENV=test, no VERCEL_ENV)", () => {
    delete process.env.VERCEL_ENV;
    process.env.NODE_ENV = "test";
    expect(downloadOriginOverride("https://pay.expanpress.com")).toBeNull();
    expect(downloadOriginOverride(PREVIEW)).toBe(PREVIEW);
  });

  it("throws on a preview build when the override is refused (no silent fall-back to the production origin)", () => {
    process.env.VERCEL_ENV = "preview";
    process.env.NODE_ENV = "production";
    process.env.DELIVERY_DOWNLOAD_ORIGIN = "https://expanpress.com"; // the production apex, refused on a preview
    expect(() => loadDeliverySection(undefined)).toThrow(/refused on a non-production build/);
  });

  it("throws on a test build when the override is refused", () => {
    delete process.env.VERCEL_ENV;
    process.env.NODE_ENV = "test";
    process.env.DELIVERY_DOWNLOAD_ORIGIN = "http://insecure.expanpress.com";
    expect(() => loadDeliverySection(undefined)).toThrow(/refused on a non-production build/);
  });

  it("ignores a refused override on production and uses the registry origin", () => {
    process.env.VERCEL_ENV = "production";
    process.env.DELIVERY_DOWNLOAD_ORIGIN = "https://evil.example";
    expect(loadDeliverySection(undefined).download_origin).toBe(DEFAULT_GLOBAL.delivery.download_origin);
  });

  it("on a non-Vercel production build, the loader ignores a refused override and keeps the registry origin", () => {
    delete process.env.VERCEL_ENV;
    process.env.NODE_ENV = "production";
    process.env.DELIVERY_DOWNLOAD_ORIGIN = "https://evil.example";
    expect(() => loadDeliverySection(undefined)).not.toThrow();
    expect(loadDeliverySection(undefined).download_origin).toBe(DEFAULT_GLOBAL.delivery.download_origin);
  });

  it("treats an empty VERCEL_ENV as unset: a refused override on production is ignored, not thrown", () => {
    process.env.VERCEL_ENV = "";
    process.env.NODE_ENV = "production";
    process.env.DELIVERY_DOWNLOAD_ORIGIN = "https://evil.example";
    expect(loadDeliverySection(undefined).download_origin).toBe(DEFAULT_GLOBAL.delivery.download_origin);
  });

  it("treats an empty DELIVERY_DOWNLOAD_ORIGIN as unset", () => {
    process.env.VERCEL_ENV = "preview";
    process.env.DELIVERY_DOWNLOAD_ORIGIN = "   ";
    expect(loadDeliverySection(undefined)).toEqual(DEFAULT_GLOBAL.delivery);
  });

  it("treats a scalar or array delivery section as absent instead of throwing", () => {
    delete process.env.DELIVERY_DOWNLOAD_ORIGIN;
    expect(() => loadDeliverySection("oops" as never)).not.toThrow();
    expect(loadDeliverySection("oops" as never)).toEqual(DEFAULT_GLOBAL.delivery);
    expect(loadDeliverySection([] as never)).toEqual(DEFAULT_GLOBAL.delivery);
  });
});
