import { NextRequest, NextResponse } from "next/server";
import { getSupabaseAdmin } from "../../../../../payments/src/supabase_admin";
import { dbFault } from "../../../../../payments/src/db_fault";
import { GLOBAL } from "../../../../../payments/src/settings_registry";
import { TOKEN_RE, tokenHash } from "../../../../../payments/src/delivery";
import { getDeliveryStorageAdapter } from "../../../../../src/adapters/storage/r2.adapter";
import { acceptsHtml, renderBrandedB2cHtml } from "../../../../src/lib/branded-html";
import { reportPaymentFault } from "../../../../../payments/src/fault_reporter";
import { saleIsRefunded } from "../../../../../payments/src/refund_mark";
import { buyerRead, buyerReadSignal, withBuyerDeadline } from "../../../../src/lib/buyer-read";
import { buyerCopyUrl } from "../../../../src/lib/buyer-copy";
import { takeReportSlot } from "../../../../src/lib/download-faults";

export const runtime = "nodejs";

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
    body: "This download link has expired, or it was switched off after a full refund or a request to delete your data. If you still need the file, reply to your receipt email or write to support.",
    plainText: "This download link has expired, or it was switched off after a full refund or a request to delete your data. If you still need the file, reply to your receipt email.",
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

// Fault reporter area for the buyer download. A label, not a tunable value.
const DOWNLOAD_AREA = "delivery.download";
/**
 * Audit H4 (2026-12-19): a buyer who paid and cannot download must page someone. Every failure here is reported to Sentry with a
 * short error id that the buyer's page also shows, so a support message can be matched to the event. The token is never sent:
 * the Sentry configs mask it in every event and trace span (redactDownloadTokens).
 */
function failDownload(request: NextRequest, reason: string, detail: string, saleId?: string): NextResponse {
  const errorId = globalThis.crypto.randomUUID().slice(0, 8);
  const slot = takeReportSlot(reason);
  if (!slot.report) {
    // Still one console line per failure, carrying the ref the buyer sees, so support can match it in the logs.
    console.error(
      `[${DOWNLOAD_AREA}] download failed (${reason}) ref=${errorId}${saleId ? ` sale_id=${saleId}` : ""}: ${detail} (Sentry report throttled)`,
    );
    return unavailableDownload(request, errorId);
  }
  const suppressed = slot.suppressed;
  reportPaymentFault(new Error(`download failed (${reason}) ref=${errorId}: ${detail}`), {
    area: DOWNLOAD_AREA,
    level: "error",
    tags: { path: reason, error_id: errorId },
    extra: { ...(saleId ? { sale_id: saleId } : {}), ...(suppressed ? { suppressed_since_last_report: suppressed } : {}) },
  });
  return unavailableDownload(request, errorId);
}

/**
 * GET /books/d/{token} (buyer delivery, ADR 0061 origin expanpress.com). Validates the hash and expiry of an
 * issued link, logs download_completed, and 302s to a short-lived signed URL: the release file, or the buyer's own copy of it.
 * Fail closed: the redirect happens only after the server-side log row is written, so an unlogged
 * download is never served. The token is never logged.
 */
export async function GET(request: NextRequest, ctx: { params: Promise<{ token: string }> }): Promise<NextResponse> {
  const { token } = await ctx.params;
  if (!TOKEN_RE.test(token)) return notFoundDownload(request);
  // Filled in once the link row is read, so a fault after that point still names the sale.
  const seen: { saleId?: string } = {};
  try {
    return await serveDownload(request, token, seen);
  } catch (err) {
    // Any rejection (a throwing admin client, a storage adapter fault) is reported with the buyer's ref, never a raw 500.
    return failDownload(request, "unexpected", `unexpected fault: ${err instanceof Error ? err.name : "non-Error"}`, seen.saleId);
  }
}

async function serveDownload(request: NextRequest, token: string, seen: { saleId?: string }): Promise<NextResponse> {
  const sb = await getSupabaseAdmin();
  if (!sb) return failDownload(request, "admin_client_unavailable", "service-role client unavailable (SUPABASE_URL or SUPABASE_SECRET_KEY unset)");

  const hash = tokenHash(token);
  const { data: link, error: linkErr } = await buyerRead(
    // All columns: copy_required is missing on a database that has never had marked copies, and naming it there would fail every download.
    sb.from("download_events").select("*").eq("token_hash", hash).eq("event_type", "link_issued"),
  ).maybeSingle();
  if (linkErr) {
    return failDownload(request, "link_lookup_failed", `link lookup failed: ${dbFault(linkErr)}`);
  }
  if (!link) return notFoundDownload(request);
  seen.saleId = link.sale_id as string;
  // Every issued link carries an expiry. A row without one is a data fault: fail closed, never serve it.
  // (Before this guard, new Date(null) read as epoch and the row was refused only as "expired".)
  if (!link.expires_at) {
    return failDownload(request, "link_without_expiry", "issued link row has no expiry", link.sale_id as string);
  }
  if (new Date(link.expires_at as string).getTime() <= Date.now()) {
    return expiredDownload(request);
  }

  const file = link.copy_required === true ? await ownCopy(request, sb, link) : await sharedFile(request, sb, link);
  if (file instanceof NextResponse) return file;

  // Asked last, after every slower step, so a refund that lands while this request runs is still seen. A link issued around the
  // time of a refund may not have been expired. A lookup fault throws, so nothing is served (failDownload).
  if (await saleIsRefunded(sb, link.sale_id as string, buyerReadSignal())) return expiredDownload(request);

  const { error: logErr } = await buyerRead(
    sb.from("download_events").insert({
      sale_id: link.sale_id,
      product_id: link.product_id,
      token_hash: hash,
      event_type: "download_completed",
      expires_at: link.expires_at,
    }),
  );
  if (logErr) {
    return failDownload(request, "download_log_failed", `download log insert failed: ${dbFault(logErr)}`, link.sale_id as string);
  }

  const res = NextResponse.redirect(file.url, 302);
  for (const [k, v] of Object.entries(downloadHeaders())) res.headers.set(k, v);
  return res;
}

type Admin = NonNullable<Awaited<ReturnType<typeof getSupabaseAdmin>>>;
/** The columns the two kinds of file need from the link row. */
interface IssuedLink {
  sale_id: string;
  product_id: string;
}

/** The buyer's own marked copy (ADR 0104), or the page to answer with. A refunded sale has no copy to miss, so its refund is asked first. */
async function ownCopy(request: NextRequest, sb: Admin, link: IssuedLink): Promise<{ url: string } | NextResponse> {
  if (await saleIsRefunded(sb, link.sale_id, buyerReadSignal())) return expiredDownload(request);
  const answer = await buyerCopyUrl(sb, link);
  if ("url" in answer) return answer;
  if ("deleted" in answer) return expiredDownload(request);
  // A refund during the lookup can take the copy away, and that is no fault.
  if (await saleIsRefunded(sb, link.sale_id, buyerReadSignal())) return expiredDownload(request);
  return failDownload(request, answer.fault, answer.detail, link.sale_id);
}

/** The release file every buyer of the product gets, or the page to answer with. */
async function sharedFile(request: NextRequest, sb: Admin, link: IssuedLink): Promise<{ url: string } | NextResponse> {
  const { data: product, error: prodErr } = await buyerRead(
    sb.from("products").select("release_path").eq("id", link.product_id),
  ).maybeSingle();
  if (prodErr) {
    return failDownload(request, "product_lookup_failed", `product lookup failed: ${dbFault(prodErr)}`, link.sale_id);
  }
  if (!product?.release_path) {
    return failDownload(request, "release_file_missing", "product has no release_path", link.sale_id);
  }

  const storage = getDeliveryStorageAdapter(sb, GLOBAL.delivery.bucket);
  const signed = await withBuyerDeadline(
    storage.createSignedDownloadUrl(product.release_path as string, GLOBAL.delivery.signed_url_seconds),
  );
  if (signed.timedOut) {
    return failDownload(request, "signed_url_timeout", "signed download URL exceeded the buyer deadline", link.sale_id);
  }
  if (!signed.value) {
    return failDownload(request, "signed_url_failed", "signed download URL could not be created", link.sale_id);
  }
  return { url: signed.value };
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
  if (!sb) return bare(500);
  // Bounded like GET, but not reported: link scanners send HEAD probes, and a probe failure costs no buyer a download.
  const { data: link, error } = await buyerRead(
    sb.from("download_events").select("sale_id, product_id, expires_at").eq("token_hash", tokenHash(token)).eq("event_type", "link_issued"),
  ).maybeSingle();
  if (error) return bare(500);
  if (!link) return bare(404);
  if (!link.expires_at) return bare(500);
  if (new Date(link.expires_at as string).getTime() <= Date.now()) return bare(410);
  try {
    return bare((await saleIsRefunded(sb, link.sale_id as string, buyerReadSignal())) ? 410 : 200);
  } catch (err) {
    // Reported under the same cap as GET, so a flood of scanner probes cannot flood Sentry.
    const detail = err instanceof Error ? err.message : "non-Error";
    const slot = takeReportSlot("head_refund_lookup_failed");
    if (slot.report) {
      reportPaymentFault(new Error(`HEAD refund lookup failed: ${detail}`), {
        area: DOWNLOAD_AREA,
        level: "error",
        tags: { path: "head_refund_lookup_failed" },
        extra: { sale_id: link.sale_id as string, ...(slot.suppressed ? { suppressed_since_last_report: slot.suppressed } : {}) },
      });
    } else {
      console.error(`[${DOWNLOAD_AREA}] HEAD refund lookup failed: ${detail} (Sentry report throttled)`);
    }
    return bare(500);
  }
}
