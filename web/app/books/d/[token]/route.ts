import * as Sentry from "@sentry/nextjs";
import { NextRequest, NextResponse } from "next/server";
import { getSupabaseAdmin } from "../../../../../payments/src/supabase_admin";
import { GLOBAL } from "../../../../../payments/src/settings_registry";
import { TOKEN_RE, tokenHash } from "../../../../../payments/src/delivery";
import { getDeliveryStorageAdapter } from "../../../../../src/adapters/storage/r2.adapter";
import { acceptsHtml, renderBrandedB2cHtml } from "../../../../src/lib/branded-html";
import { sandboxAllowed } from "../../../api/billing/checkout/checkout-helpers";

export const runtime = "nodejs";

/** A download link refused by the environment gate: a sandbox or unrecorded link on a deployment where sandbox is not allowed.
 *  The buyer sees 404 Not Found, so the operator must see it too: logged, and reported to Sentry with a tag. No token, no buyer data. */
function environmentGated(link: { sale_id?: unknown; environment?: unknown }, method: "GET" | "HEAD"): boolean {
  if (link.environment === "production" || sandboxAllowed()) return false;
  const saleId = String(link.sale_id ?? "unknown");
  const linkEnvironment = String(link.environment ?? "null");
  console.error(`[delivery] download link for sale ${saleId} refused by the environment gate (link_environment=${linkEnvironment}, method=${method})`);
  // Only the buyer's GET is reported. A HEAD is a link-scanner probe that can repeat without limit, so it is logged, not sent.
  if (method === "GET") {
    Sentry.captureMessage("download link refused by the environment gate", {
      level: "error",
      tags: { surface: "download_route", reason: "download_environment_gated", link_environment: linkEnvironment },
    });
  }
  return true;
}

/** Reports a download fault to Sentry under a fixed reason tag. The message is constant and carries no buyer data, token or
 *  database text, so the operator sees which step failed without any of those reaching Sentry. */
function reportDownloadFault(reason: string, tags: Record<string, string> = {}): void {
  Sentry.captureMessage("download route fault", { level: "error", tags: { surface: "download_route", reason, ...tags } });
}

/**
 * Every response this route sends (HTML and plain-text error pages, the 302 redirect, and the HEAD probe)
 * carries Referrer-Policy: no-referrer, so a buyer's browser never sends the /books/d/{token} URL to a
 * third party from a page that links out. Single source for the header; add headers here, not per response.
 */
function downloadHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return { "referrer-policy": "no-referrer", "cache-control": "no-store", ...extra };
}

function downloadErrorResponse(
  request: NextRequest,
  opts: {
    status: 404 | 410 | 500;
    kicker: string;
    title: string;
    heading: string;
    body: string;
    plainText: string;
    referenceId?: string;
  },
): NextResponse {
  if (acceptsHtml(request.headers)) {
    const html = renderBrandedB2cHtml({
      title: opts.title,
      kicker: opts.kicker,
      heading: opts.heading,
      body: opts.body,
      referenceId: opts.referenceId,
      includeSupportLink: true,
    });
    return new NextResponse(html, {
      status: opts.status,
      headers: downloadHeaders({
        "content-type": "text/html; charset=utf-8",
        "x-robots-tag": "noindex, nofollow",
      }),
    });
  }
  return new NextResponse(opts.plainText, {
    status: opts.status,
    headers: downloadHeaders({ "content-type": "text/plain; charset=utf-8" }),
  });
}

function notFoundDownload(request: NextRequest): NextResponse {
  return downloadErrorResponse(request, {
    status: 404,
    title: "404 Not Found · Download link",
    kicker: "404 Not Found",
    heading: "Download link not found",
    body: "This download link is invalid or does not exist. Check your receipt email or contact support.",
    plainText: "Not found",
  });
}

function expiredDownload(request: NextRequest): NextResponse {
  return downloadErrorResponse(request, {
    status: 410,
    title: "410 Gone · Download link expired",
    kicker: "410 Gone",
    heading: "This download link has expired",
    body: "This download link has expired. Reply to your receipt email or write to support for a new one.",
    plainText: "This download link has expired. Reply to your receipt email for a new one.",
  });
}

function unavailableDownload(request: NextRequest, errorId?: string): NextResponse {
  return downloadErrorResponse(request, {
    status: 500,
    title: "500 Internal Server Error · Download unavailable",
    kicker: "500 Internal Server Error",
    heading: "Download temporarily unavailable",
    body: "We could not prepare your download right now. Please try again shortly or contact support.",
    plainText: errorId ? `Download unavailable. Please try again shortly (ref ${errorId}).` : "Download unavailable",
    referenceId: errorId,
  });
}

/**
 * GET /books/d/{token} (buyer delivery, ADR 0061 origin expanpress.com). Validates the hash and expiry of an
 * issued link, logs download_completed, and 302s to a short-lived signed URL for the release file.
 * Fail closed: the redirect happens only after the server-side log row is written, so an unlogged
 * download is never served. The token is never logged.
 */
export async function GET(request: NextRequest, ctx: { params: Promise<{ token: string }> }): Promise<NextResponse> {
  const { token } = await ctx.params;
  if (!TOKEN_RE.test(token)) return notFoundDownload(request);

  const sb = await getSupabaseAdmin();
  if (!sb) {
    console.error("[delivery] admin client unavailable (GET)");
    reportDownloadFault("download_admin_client_unavailable", { method: "GET" });
    return unavailableDownload(request);
  }

  const hash = tokenHash(token);
  const { data: link, error: linkErr } = await sb
    .from("download_events")
    .select("sale_id, product_id, expires_at, environment")
    .eq("token_hash", hash)
    .eq("event_type", "link_issued")
    .maybeSingle();
  if (linkErr) {
    console.error(`[delivery] link lookup failed (GET), code=${linkErr.code ?? "unknown"}`);
    reportDownloadFault("download_lookup_failed", { method: "GET" });
    return unavailableDownload(request);
  }
  if (!link) return notFoundDownload(request);
  // Every issued link carries an expiry. A row without one is a data fault: fail closed, never serve it.
  // (Before this guard, new Date(null) read as epoch and the row was refused only as "expired".)
  if (!link.expires_at) {
    console.error(`[delivery] link row for sale ${link.sale_id as string} has no expiry`);
    reportDownloadFault("download_link_missing_expiry", { method: "GET" });
    return unavailableDownload(request);
  }
  if (new Date(link.expires_at as string).getTime() <= Date.now()) {
    return expiredDownload(request);
  }
  // Fail closed. Only an explicit production link is served where sandbox is not allowed (a production deployment). A sandbox
  // link, or a link with no recorded environment (NULL, e.g. issued before the environment column), is a 404 Not Found there.
  if (environmentGated(link, "GET")) return notFoundDownload(request);

  const { data: product, error: prodErr } = await sb
    .from("products")
    .select("release_path")
    .eq("id", link.product_id as string)
    .maybeSingle();
  if (prodErr) {
    console.error(`[delivery] product lookup failed (GET), code=${prodErr.code ?? "unknown"}`);
    reportDownloadFault("download_product_lookup_failed", { method: "GET" });
    return unavailableDownload(request);
  }
  if (!product?.release_path) {
    console.error(`[delivery] release file missing for sale ${link.sale_id as string}`);
    reportDownloadFault("download_release_missing", { method: "GET" });
    return unavailableDownload(request);
  }

  const storage = getDeliveryStorageAdapter(sb, GLOBAL.delivery.bucket);
  const signedUrl = await storage.createSignedDownloadUrl(
    product.release_path as string,
    GLOBAL.delivery.signed_url_seconds,
  );
  if (!signedUrl) {
    // The id is quoted in the server log so a buyer report can be matched to this failure.
    const errorId = globalThis.crypto.randomUUID().slice(0, 8);
    console.error(`[delivery] error=${errorId} signed URL failed for sale ${link.sale_id as string}`);
    reportDownloadFault("download_signed_url_failed", { method: "GET", error_id: errorId });
    return unavailableDownload(request, errorId);
  }

  const { error: logErr } = await sb.from("download_events").insert({
    sale_id: link.sale_id,
    product_id: link.product_id,
    token_hash: hash,
    event_type: "download_completed",
    expires_at: link.expires_at,
  });
  if (logErr) {
    console.error(`[delivery] download log failed, code=${logErr.code ?? "unknown"}`);
    reportDownloadFault("download_log_failed", { method: "GET" });
    return unavailableDownload(request);
  }

  const res = NextResponse.redirect(signedUrl, 302);
  for (const [k, v] of Object.entries(downloadHeaders())) res.headers.set(k, v);
  return res;
}

/**
 * HEAD /books/d/{token}: non-logging probe. Email scanners/link previewers often HEAD before the buyer clicks;
 * this validates token shape, existence and expiry (200/404/410) but never signs an R2 URL and never writes
 * download_completed. Any other fault is a bodyless 500. The token is never logged.
 */
export async function HEAD(_request: NextRequest, ctx: { params: Promise<{ token: string }> }): Promise<NextResponse> {
  const { token } = await ctx.params;
  const bare = (status: number) => new NextResponse(null, { status, headers: downloadHeaders() });
  if (!TOKEN_RE.test(token)) return bare(404);
  const sb = await getSupabaseAdmin();
  if (!sb) {
    console.error("[delivery] admin client unavailable (HEAD)");
    reportDownloadFault("download_admin_client_unavailable", { method: "HEAD" });
    return bare(500);
  }
  const { data: link, error } = await sb
    .from("download_events")
    .select("sale_id, product_id, expires_at, environment")
    .eq("token_hash", tokenHash(token))
    .eq("event_type", "link_issued")
    .maybeSingle();
  if (error) {
    console.error(`[delivery] link lookup failed (HEAD), code=${error.code ?? "unknown"}`);
    reportDownloadFault("download_lookup_failed", { method: "HEAD" });
    return bare(500);
  }
  if (!link) return bare(404);
  if (!link.expires_at) {
    console.error(`[delivery] link row for sale ${link.sale_id as string} has no expiry (HEAD)`);
    reportDownloadFault("download_link_missing_expiry", { method: "HEAD" });
    return bare(500);
  }
  if (new Date(link.expires_at as string).getTime() <= Date.now()) return bare(410);
  if (environmentGated(link, "HEAD")) return bare(404);
  return bare(200);
}
