import { NextResponse, type NextRequest } from "next/server";
import { reportPaymentFault } from "../../../../../payments/src/fault_reporter";
import { acceptsHtml, renderBrandedB2cHtml } from "../../../../src/lib/branded-html";

/**
 * Audit H2 (2026-12-19): a buyer whose browser posts the checkout form (no JavaScript, more than one rail, a non-Paddle rail or
 * a misconfigured overlay) must never see a raw JSON document. When the request asks for HTML, an error answer is re-rendered as
 * the branded B2C page with the same status and headers (Retry-After included). The JavaScript path sends Accept:
 * application/json and keeps the JSON body unchanged, so its inline error handling is untouched.
 */

type ErrorBody = { ok?: unknown; error?: unknown; code?: unknown };

/** Attribution the buyer arrived with (the params buildAttributionRef reads), carried back so a retry keeps it. */
export type RetryAttribution = { src?: string | null; dub_id?: string | null };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ATTR_VALUE_RE = /^[A-Za-z0-9._~-]{1,128}$/;

/**
 * A path back to the product's checkout page. /checkout/[productId] resolves only a product UUID (fetchCheckoutProduct), so a
 * slug or handle ref gets no link and the page falls back to the catalog rather than a 404. Attribution values in a safe
 * charset are carried as query params so a retry is attributed like the first attempt.
 */
function checkoutPathFor(product: string | null | undefined, attribution?: RetryAttribution): string | undefined {
  const ref = (product ?? "").trim();
  if (!UUID_RE.test(ref)) return undefined;
  const qs = new URLSearchParams();
  for (const key of ["src", "dub_id"] as const) {
    const value = attribution?.[key]?.trim();
    if (value && ATTR_VALUE_RE.test(value)) qs.set(key, value);
  }
  const query = qs.toString();
  return `/checkout/${ref.toLowerCase()}${query ? `?${query}` : ""}`;
}

function copyFor(status: number, message: string): { kicker: string; heading: string; body: string } {
  if (status >= 500) {
    return {
      kicker: `${status} · Checkout paused`,
      heading: "Checkout is not available right now",
      // A 5xx message names an internal cause; the buyer gets a plain one. Nothing is charged before the provider's page opens.
      body: "Something went wrong on our side before any payment was taken, so nothing was charged. Please try again in a few minutes.",
    };
  }
  if (status === 404) {
    return { kicker: "404 · Not found", heading: "We could not find that book", body: message };
  }
  if (status === 409) {
    return { kicker: "409 · Please try again", heading: "Your checkout needs a fresh start", body: message };
  }
  return { kicker: `${status} · Checkout`, heading: "We could not start your checkout", body: message };
}

export async function brandedForBuyer(
  request: NextRequest,
  res: NextResponse,
  product?: string | null,
  attribution?: RetryAttribution,
): Promise<NextResponse> {
  if (res.status < 400 || !acceptsHtml(request.headers)) return res;
  if (!(res.headers.get("content-type") ?? "").includes("application/json")) return res;
  let body: ErrorBody | null = null;
  try {
    body = (await res.clone().json()) as ErrorBody;
  } catch (err) {
    console.error("[checkout] an error answer was not valid JSON:", err instanceof Error ? err.name : "unknown error");
    body = null;
  }
  const message = typeof body?.error === "string" && body.error.trim() !== "" ? body.error : "Please go back and try again.";
  const code = typeof body?.code === "string" && body.code.trim() !== "" ? body.code : undefined;
  const copy = copyFor(res.status, message);
  // The checkout page of a product that was not found is a 404 too, so the page keeps its default catalog link.
  const checkoutPath = res.status === 404 ? undefined : checkoutPathFor(product, attribution);
  const html = renderBrandedB2cHtml({
    title: copy.heading,
    kicker: copy.kicker,
    heading: copy.heading,
    body: copy.body,
    ...(checkoutPath ? { ctaLabel: "Back to checkout", ctaHref: checkoutPath } : {}),
    referenceId: code,
    includeSupportLink: true,
  });
  const headers = new Headers(res.headers);
  headers.set("content-type", "text/html; charset=utf-8");
  headers.set("cache-control", "no-store");
  headers.set("x-robots-tag", "noindex, nofollow");
  headers.delete("content-length");
  return new NextResponse(html, { status: res.status, headers });
}

/**
 * Runs a checkout handler and turns an unexpected rejection into the route's JSON 500, reported once, so a buyer's browser
 * still gets the branded page and never the framework's raw error.
 */
export async function settleCheckout(run: () => Promise<NextResponse>, area: string): Promise<NextResponse> {
  try {
    return await run();
  } catch (err) {
    reportPaymentFault(err instanceof Error ? err : new Error(String(err)), { area, level: "error", tags: { path: "checkout_unexpected" } });
    return NextResponse.json({ ok: false, error: "Checkout failed unexpectedly.", code: "checkout_unexpected" }, { status: 500 });
  }
}
