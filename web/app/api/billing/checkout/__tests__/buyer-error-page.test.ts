import { describe, expect, it, vi } from "vitest";
import { NextRequest, NextResponse } from "next/server";
import { GLOBAL } from "../../../../../../payments/src/settings_registry";

const reportPaymentFault = vi.hoisted(() => vi.fn());
vi.mock("../../../../../../payments/src/fault_reporter", () => ({ reportPaymentFault }));

const { brandedForBuyer, settleCheckout } = await import("../buyer-error-page");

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

  it("links a 404 to the catalog even for a UUID ref, since that product's checkout page is also a 404", async () => {
    const id = "9a3b37eb-3aca-4bb9-b320-bafa3efdfbbc";
    const json = NextResponse.json({ ok: false, error: "Product not found", code: "product_not_found" }, { status: 404 });
    const html = await (await brandedForBuyer(req(BROWSER_ACCEPT), json, id)).text();
    expect(html).not.toContain(`/checkout/${id}`);
    expect(html).toContain(`class="cta" href="${GLOBAL.storefront.b2c_landing_url}"`);
    expect(html).toContain(GLOBAL.storefront.browse_books_label);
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

  it("keeps JSON when the client refuses HTML with q=0", async () => {
    const json = NextResponse.json({ ok: false, error: "x", code: "y" }, { status: 409 });
    expect(await brandedForBuyer(req("text/html;q=0, application/json"), json, "p")).toBe(json);
  });

  it("gives a slug ref no checkout link, since the checkout page resolves only a product UUID", async () => {
    const json = NextResponse.json({ ok: false, error: "x", code: "y" }, { status: 409 });
    const html = await (await brandedForBuyer(req(BROWSER_ACCEPT), json, "retire-early")).text();
    expect(html).not.toContain("/checkout/retire-early");
  });

  it("carries safe attribution into the retry link and drops unsafe values", async () => {
    const json = NextResponse.json({ ok: false, error: "x", code: "y" }, { status: 409 });
    const res = await brandedForBuyer(req(BROWSER_ACCEPT), json, "9A3B37EB-3ACA-4BB9-B320-BAFA3EFDFBBC", { src: "ig", dub_id: "a b<c" });
    const html = await res.text();
    expect(html).toContain('href="/checkout/9a3b37eb-3aca-4bb9-b320-bafa3efdfbbc?src=ig"');
  });

  it("turns an unexpected rejection into a reported JSON 500 that a browser then sees branded", async () => {
    const res = await settleCheckout(() => Promise.reject(new Error("boom")), "checkout");
    expect(res.status).toBe(500);
    expect(reportPaymentFault).toHaveBeenCalledTimes(1);
    expect(reportPaymentFault).toHaveBeenCalledWith(new Error("boom"), { area: "checkout", level: "error", tags: { path: "checkout_unexpected" } });
    const branded = await brandedForBuyer(req(BROWSER_ACCEPT), res, null);
    expect(branded.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(await branded.text()).toContain("checkout_unexpected");
  });
});
