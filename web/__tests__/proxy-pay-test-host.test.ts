// pay-test.expanpress.com gets the same confinement as pay.expanpress.com (ADR 0061 amendment, 2026-12-13).
// It is the sandbox and KYC checkout origin, so it must serve only checkout, the buyer legal set and the
// disallow-all robots file, and never the creator site. Pay-host requests return before any Supabase call,
// so no mocks are needed.
import { afterEach, describe, expect, it, vi } from "vitest";
import { GLOBAL as GATE_SETTINGS } from "../../payments/src/settings_registry";

// The buyer-country gate is a settings switch, default off (Founder 2026-12-17). The suites below assert the gate on.
GATE_SETTINGS.payments.buyer_country_gate_enabled = true;

const PAY_TEST = "https://pay-test.expanpress.com";

function hostRequest(url: string, headers: Record<string, string> = {}, method = "GET"): unknown {
  return { cookies: { getAll: () => [], set: () => undefined }, url, method, headers: new Headers(headers) };
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("pay-test host confinement", () => {
  it("rewrites robots.txt to the disallow-all file", async () => {
    const { proxy } = await import("../proxy");
    const res = await proxy(hostRequest(`${PAY_TEST}/robots.txt`) as never);
    expect(res.headers.get("x-middleware-rewrite")).toContain("/robots-pay.txt");
  });

  it("serves the noindex pay landing page at /", async () => {
    const { proxy } = await import("../proxy");
    const res = await proxy(hostRequest(`${PAY_TEST}/`) as never);
    expect(res.status).toBe(200);
    expect(res.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    expect(res.headers.get("location")).toBeNull();
  });

  it("serves checkout pages, the checkout API and the buyer legal set", async () => {
    const { proxy } = await import("../proxy");
    for (const path of ["/checkout/p1", "/api/billing/checkout?product=p1", "/books/legal/terms.html"]) {
      const res = await proxy(hostRequest(`${PAY_TEST}${path}`, { "x-vercel-ip-country": "US" }) as never);
      expect(res.status, path).toBe(200);
      expect(res.headers.get("location"), path).toBeNull();
    }
  });

  it("returns a hard 404 with no redirect for creator, B2B and legacy paths", async () => {
    const { proxy } = await import("../proxy");
    for (const path of ["/creator", "/creator/dashboard", "/terms.html", "/books", "/c/someone", "/d/token"]) {
      const res = await proxy(hostRequest(`${PAY_TEST}${path}`) as never);
      expect(res.status, path).toBe(404);
      expect(res.headers.get("location"), path).toBeNull();
    }
  });

  it("applies the buyer country block as on pay", async () => {
    const { proxy } = await import("../proxy");
    const res = await proxy(hostRequest(`${PAY_TEST}/checkout/p1`, { "x-vercel-ip-country": "DE" }) as never);
    expect(res.status).toBe(403);
  });

  it("confines the trailing-dot form of both pay hosts", async () => {
    const { proxy } = await import("../proxy");
    for (const origin of ["https://pay-test.expanpress.com.", "https://pay.expanpress.com."]) {
      const res = await proxy(hostRequest(`${origin}/terms.html`) as never);
      expect(res.status, origin).toBe(404);
    }
  });

  it("does not confine a look-alike host", async () => {
    const { proxy } = await import("../proxy");
    const res = await proxy(hostRequest("https://pay-test.expanpress.com.evil.example/terms.html") as never);
    expect(res.status).not.toBe(404);
  });

  it("E2E host override maps a localhost request to pay-test only outside production", async () => {
    const { proxy } = await import("../proxy");
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("E2E_PROXY_HOST_OVERRIDE", "1");
    const dev = await proxy(hostRequest("http://localhost:3100/terms.html", { host: "pay-test.expanpress.com" }) as never);
    expect(dev.status).toBe(404);

    vi.stubEnv("NODE_ENV", "production");
    const prod = await proxy(hostRequest("http://localhost:3100/terms.html", { host: "pay-test.expanpress.com" }) as never);
    expect(prod.status).not.toBe(404);
  });
});

// #173 F-03: Next's own slash 308 is off (skipTrailingSlashRedirect), so proxy.ts owns the trailing slash.
describe("trailing slash on pay and other hosts", () => {
  const PAY_ORIGINS = ["https://pay.expanpress.com", "https://pay-test.expanpress.com", "https://pay-test.expanpress.com."];

  it("returns a hard 404 with no redirect for slash-suffixed legacy and creator paths on both pay hosts", async () => {
    const { proxy } = await import("../proxy");
    for (const origin of PAY_ORIGINS) {
      for (const path of ["/c/someone/", "/c/someone/book/", "/d/token/", "/creator/", "/books/", "/robots.txt/"]) {
        const res = await proxy(hostRequest(`${origin}${path}`) as never);
        expect(res.status, origin + path).toBe(404);
        expect(res.headers.get("location"), origin + path).toBeNull();
      }
    }
  });

  it("keeps a same-host 308 for a slash-suffixed path a pay host serves", async () => {
    const { proxy } = await import("../proxy");
    const res = await proxy(hostRequest("https://pay-test.expanpress.com/checkout/p1/?x=1") as never);
    expect(res.status).toBe(308);
    expect(res.headers.get("location")).toBe("https://pay-test.expanpress.com/checkout/p1?x=1");
  });

  it("keeps Next's one-hop 308 to the no-slash form on the apex, query included", async () => {
    const { proxy } = await import("../proxy");
    for (const [from, to] of [
      ["https://expanpress.com/c/someone/?ref=a", "https://expanpress.com/c/someone?ref=a"],
      ["https://expanpress.com/books/x/", "https://expanpress.com/books/x"],
      ["https://expanpress.com/api/billing/webhook/", "https://expanpress.com/api/billing/webhook"],
    ]) {
      const res = await proxy(hostRequest(from, {}, "POST") as never);
      expect(res.status, from).toBe(308);
      expect(res.headers.get("location"), from).toBe(to);
    }
  });

  it("never turns a double-slash path into a redirect to another host", async () => {
    const { proxy } = await import("../proxy");
    const res = await proxy(hostRequest("https://expanpress.com//evil.example/") as never);
    expect(res.status).toBe(308);
    expect(new URL(res.headers.get("location")!).host).toBe("expanpress.com");
  });

  it("leaves / alone", async () => {
    const { proxy } = await import("../proxy");
    const res = await proxy(hostRequest("https://pay.expanpress.com/") as never);
    expect(res.status).toBe(200);
  });
});

