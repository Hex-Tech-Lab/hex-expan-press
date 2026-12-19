import { describe, expect, it } from "vitest";
import { NextRequest, NextResponse } from "next/server";
import { brandedForBuyer } from "../buyer-error-page";

function req(accept: string): NextRequest {
  return new NextRequest("https://pay.expanpress.com/api/billing/checkout", { method: "POST", headers: { accept } });
}

const BROWSER_ACCEPT = "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8";

describe("brandedForBuyer (audit H2: no raw JSON page for a buyer)", () => {
  it("renders a branded HTML page with the same status and Retry-After for a browser form post", async () => {
    const json = NextResponse.json({ ok: false, error: "Checkout is temporarily unavailable. Please try again shortly.", code: "lookup_unavailable" }, { status: 503 });
    json.headers.set("Retry-After", "30");
    const res = await brandedForBuyer(req(BROWSER_ACCEPT), json, "9a3b37eb-3aca-4bb9-b320-bafa3efdfbbc");
    expect(res.status).toBe(503);
    expect(res.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(res.headers.get("retry-after")).toBe("30");
    expect(res.headers.get("cache-control")).toBe("no-store");
    const html = await res.text();
    expect(html).toContain("<!doctype html>");
    expect(html).toContain("nothing was charged");
    expect(html).toContain("lookup_unavailable");
    expect(html).toContain('href="/checkout/9a3b37eb-3aca-4bb9-b320-bafa3efdfbbc"');
    expect(html).not.toContain('"ok":false');
  });

  it("shows the route's own buyer-facing message for a 4xx", async () => {
    const json = NextResponse.json({ ok: false, error: "Product not found", code: "product_not_found" }, { status: 404 });
    const html = await (await brandedForBuyer(req(BROWSER_ACCEPT), json, "missing")).text();
    expect(html).toContain("We could not find that book");
    expect(html).toContain("Product not found");
  });

  it("keeps JSON for the JavaScript checkout, which sends Accept: application/json", async () => {
    const json = NextResponse.json({ ok: false, error: "x", code: "y" }, { status: 409 });
    const res = await brandedForBuyer(req("application/json"), json, "p");
    expect(res).toBe(json);
  });

  it("leaves a redirect or success untouched", async () => {
    const redirect = NextResponse.redirect("https://sandbox.whop.com/checkout/x", 303);
    expect(await brandedForBuyer(req(BROWSER_ACCEPT), redirect, "p")).toBe(redirect);
  });

  it("links to the catalog, not a built path, when the product ref has a slash or odd characters", async () => {
    const json = NextResponse.json({ ok: false, error: "Product not found", code: "product_not_found" }, { status: 404 });
    const html = await (await brandedForBuyer(req(BROWSER_ACCEPT), json, "ada/book\"><script>")).text();
    expect(html).not.toContain("/checkout/ada");
    expect(html).not.toContain("<script>");
  });
});
