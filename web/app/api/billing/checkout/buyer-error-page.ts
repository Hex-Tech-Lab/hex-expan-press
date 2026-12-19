import { NextResponse, type NextRequest } from "next/server";
import { acceptsHtml, renderBrandedB2cHtml } from "../../../../src/lib/branded-html";

/**
 * Audit H2 (2026-12-19): a buyer whose browser posts the checkout form (no JavaScript, more than one rail, a non-Paddle rail or
 * a misconfigured overlay) must never see a raw JSON document. When the request asks for HTML, an error answer is re-rendered as
 * the branded B2C page with the same status and headers (Retry-After included). The JavaScript path sends Accept:
 * application/json and keeps the JSON body unchanged, so its inline error handling is untouched.
 */

type ErrorBody = { ok?: unknown; error?: unknown; code?: unknown };

/** A path back to the product's checkout page, only for a single-segment ref (an id or a bare slug); anything else gets the catalog. */
function checkoutPathFor(product: string | null | undefined): string | undefined {
  const ref = (product ?? "").trim();
  return /^[A-Za-z0-9_-]{1,128}$/.test(ref) ? `/checkout/${ref}` : undefined;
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

export async function brandedForBuyer(request: NextRequest, res: NextResponse, product?: string | null): Promise<NextResponse> {
  if (res.status < 400 || !acceptsHtml(request.headers)) return res;
  if (!(res.headers.get("content-type") ?? "").includes("application/json")) return res;
  let body: ErrorBody | null = null;
  try {
    body = (await res.clone().json()) as ErrorBody;
  } catch {
    body = null;
  }
  const message = typeof body?.error === "string" && body.error.trim() !== "" ? body.error : "Please go back and try again.";
  const code = typeof body?.code === "string" && body.code.trim() !== "" ? body.code : undefined;
  const copy = copyFor(res.status, message);
  const checkoutPath = checkoutPathFor(product);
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
