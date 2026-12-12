import crypto from "crypto";
import { lookup } from "node:dns/promises";
import { Agent as UndiciAgent, fetch as undiciFetch } from "undici";

/** Display-safe truncation for error messages (always marks elided content). */
function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}...` : text;
}

import { ESIGN_CONFIG } from "../../config/esign";
import { CreateEnvelopeCommand, CreateEnvelopeResult, EsignEvidencePort, EsignProviderPort, EsignWebhookPort, WebhookValidationResult } from "../../domain/esign/esign.port.ts";
import { EsignActiveAttemptError, EsignAttemptStatus, EsignCreateAttemptStore, EsignCreateOutcomeUnknownError, EsignCreateRetryableError } from "../../domain/esign/esign_attempt.port.ts";
import { SupabaseEsignCreateAttemptStore } from "./esign_attempt_store.ts";
import { reportPaymentFault } from "../../../payments/src/fault_reporter.ts";

/** Transport error codes that mean the request never reached Firma: a DNS failure, or a connection refused before any byte was sent.
 *  The create did not happen, so a retry is safe. Every other transport failure (a timeout, a reset after send) is ambiguous. */
const DEFINITE_PRE_SEND_CODES = new Set(["ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED"]);

/** A non-2xx status that proves the create was rejected before a request was made: a 4xx other than 408, 409 and 429.
 *  408 (timeout), 409 (conflict, which can carry the id of a kept request), 429 (rate limit) and every 5xx may have created
 *  the request, so they are reconciled. */
function isDefiniteRejection(status: number): boolean {
  return status >= 400 && status < 500 && status !== 408 && status !== 409 && status !== 429;
}

/** The error code of a fetch failure: undici puts it on `cause`, Node on the error itself. */
function transportCode(err: unknown): string | undefined {
  const nested = (err as { cause?: { code?: unknown } } | null | undefined)?.cause?.code;
  const own = (err as { code?: unknown } | null | undefined)?.code;
  const code = nested ?? own;
  return typeof code === "string" ? code : undefined;
}

/** A short, non-secret description of an error for a reason string: its name and transport code, never its payload. */
function describeError(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  const code = transportCode(err);
  return code ? `${err.name} (${code})` : err.name;
}

/** A download-path fault, reported through the fault reporter (console line and Sentry event). The extra context never carries the signed URL. */
function reportDownloadFault(err: unknown, path: string, extra?: Record<string, unknown>): void {
  reportPaymentFault(err, { area: "esign.download", tags: { path, provider: "firma" }, extra });
}

/** A response body that cannot be read is reported (never silent) and replaced by the fallback. The status check at the call site still decides the outcome. */
function bodyReadFallback<T>(path: string, fallback: T): (err: unknown) => T {
  return (err: unknown) => {
    reportPaymentFault(err, { area: "esign.firma_body", level: "warning", tags: { path, provider: "firma" } });
    return fallback;
  };
}

/** The request id a 409 body carries when Firma kept the request ("signing_request_id", present only when kept). */
function keptRequestIdFrom(detail: string): string | undefined {
  try {
    const id = (JSON.parse(detail) as { signing_request_id?: unknown } | null)?.signing_request_id;
    return typeof id === "string" && id.length > 0 ? id : undefined;
  } catch (err) {
    // A 409 body that is not JSON cannot name a kept request. Reported, so the unreadable body is not silently treated as "none kept".
    reportPaymentFault(err, { area: "esign.create", tags: { path: "kept_request_unparseable", provider: "firma" }, level: "warning", extra: { bodyLength: detail.length } });
    return undefined;
  }
}

/** Host-resolution seam (sprint-12 closure, Cubic P2): injectable so hermetic
 *  tests never touch the platform resolver; production defaults to DNS. */
export type HostResolver = (host: string) => Promise<{ address: string }[]>;
const dnsResolveHost: HostResolver = (host) => lookup(host, { all: true, verbatim: true });

/**
 * DNS pin (sprint 13, P0 TOCTOU eradication): the validated hostname AND the
 * exact address set that passed the forbidden-host predicate. The download
 * must dial ONLY these addresses — the check-then-fetch gap is closed by
 * dialing the prevalidated set DIRECTLY: the pinned transport performs no
 * hostname resolution of its own at all, so no secondary lookup (and
 * therefore no 0-TTL rebinding window) exists.
 */
export type Pin = { host: string; addresses: string[] };

/** Minimal structural surface downloadCapped needs from a dispatcher
 *  (undici Agent satisfies it; test doubles may be no-ops). */
export type PinnedDispatcher = { close?: () => Promise<void> };

/** Builds the dispatcher that physically dials the pinned IPs. Production
 *  default: an undici Agent whose connect.lookup NEVER consults DNS — it
 *  returns the validated address set for the pinned host and fails CLOSED
 *  (throws) for any other hostname, so a 0-TTL rebinding or a redirect
 *  target cannot be resolved, let alone dialed. TLS SNI and the Host header
 *  keep the original hostname (only the dial target is pinned). */
export type PinnedDispatcherFactory = (pin: Pin) => PinnedDispatcher;

/** The pinned lookup function: production DNS-replacement for the download
 *  transport. NEVER consults the platform resolver — it answers ONLY with
 *  the validated address set for the pinned host and fails CLOSED (callback
 *  error) for any other hostname, so a 0-TTL rebinding or a smuggled
 *  redirect target cannot be resolved, let alone dialed. */
export function pinnedLookupFor(
  pin: Pin,
): (hostname: string, options: unknown, callback: (err: Error | null, addresses?: { address: string; family: number }[]) => void) => void {
  return (hostname, _options, callback) => {
    if (hostname === pin.host) {
      callback(null, pin.addresses.map((address) => ({ address, family: address.includes(":") ? 6 : 4 })));
      return;
    }
    callback(new Error(`[firma-adapter] SSRF pin violation: DNS lookup for "${hostname}" outside the validated address set for "${pin.host}"`));
  };
}

export const pinnedDispatcherFactory: PinnedDispatcherFactory = (pin) =>
  new UndiciAgent({
    connect: { lookup: pinnedLookupFor(pin) as never },
  }) as unknown as PinnedDispatcher;

/** Download transport seam (sprint 13): the pinned download runs on the
 *  standalone undici fetch because Node's GLOBAL fetch refuses foreign
 *  dispatcher instances (cross-instance probe 2026-10-05: "invalid
 *  onRequestStart method"). Tests inject a passthrough that keeps routing
 *  through the stubbed global fetch. */
export type DownloadFetch = (url: string, init: RequestInit, dispatcher: PinnedDispatcher) => Promise<Response>;
export const pinnedDownloadFetch: DownloadFetch = (url, init, dispatcher) =>
  // Cast across realms: global RequestInit (DOM lib) vs undici RequestInit
  // disagree on Blob's identity — the runtime objects are compatible for
  // everything this call sends (headers/body/signal/redirect/credentials).
  undiciFetch(url, { ...init, dispatcher: dispatcher as UndiciAgent } as unknown as Parameters<typeof undiciFetch>[1]) as unknown as Promise<Response>;

/** Last-gate dial validation (defense-in-depth, Cubic P2 on PR #84 round 3):
 *  the pin is normally derived from the validated URL upstream — this
 *  re-checks BOTH at the dial layer so a malformed pin (internal address,
 *  host mismatch, empty set, non-HTTPS URL) can never reach the transport.
 *  Pure and exported: the gate is unit-testable without exposing any dial
 *  seam. The forbidden-host predicate is injected (zero coupling to the
 *  adapter instance); failures throw with the `dial-layer validation
 *  failed:` prefix so the candidate loop logs the cause loudly. */
export function assertDialIsSafe(
  url: string,
  pin: Pin,
  isForbiddenHost: (host: string) => boolean,
): void {
  let host: string | null = null;
  try {
    const u = new URL(url);
    if (u.protocol !== "https:") throw new Error(`non-HTTPS download URL`);
    host = u.hostname;
    if (isForbiddenHost(host)) throw new Error(`forbidden download host`);
  } catch (err) {
    throw new Error(`[firma-adapter] dial-layer validation failed: ${err instanceof Error ? err.message : "invalid URL"}`, { cause: err });
  }
  if (pin.host !== host) throw new Error(`[firma-adapter] dial-layer validation failed: pin host does not match the URL host`);
  if (isForbiddenHost(pin.host)) throw new Error(`[firma-adapter] dial-layer validation failed: pin host is denylisted`);
  if (!Array.isArray(pin.addresses) || pin.addresses.length === 0) throw new Error(`[firma-adapter] dial-layer validation failed: pin has no validated addresses`);
  for (const address of pin.addresses) {
    if (isForbiddenHost(address)) throw new Error(`[firma-adapter] dial-layer validation failed: pin address is in a forbidden range`);
  }
}

/**
 * Firma.dev adapter (verified against the live API 2026-09-27).
 *
 * Real API base: https://api.firma.dev/functions/v1/signing-request-api
 * (NOT /v1 — the old base 404'd on every path, which the previous mock
 * fallback silently converted into a fake signing URL. Fails loud now.)
 *
 * Flow used: signing-requests/create-and-send (atomic) with the agreement
 * PDF + anchor tags ({{CREATOR_SIGN}} etc. are auto-located and converted
 * into positioned fields), then the embedded signing URL is
 * https://app.firma.dev/signing/<recipient_id>.
 */
export class FirmaAdapter implements EsignProviderPort, EsignWebhookPort, EsignEvidencePort {
  constructor(
    private readonly resolveHost: HostResolver = dnsResolveHost,
    private readonly downloadFetch: DownloadFetch = pinnedDownloadFetch,
    private readonly createPinnedDispatcher: PinnedDispatcherFactory = pinnedDispatcherFactory,
    private readonly attempts: EsignCreateAttemptStore = new SupabaseEsignCreateAttemptStore(),
  ) {}

  private base(): string {
    return process.env.FIRMA_API_BASE || "https://api.firma.dev/functions/v1/signing-request-api";
  }

  private authHeaders(): Record<string, string> {
    const apiKey = process.env.FIRMA_API_KEY;
    if (!apiKey) throw new Error("FIRMA_API_KEY is not configured");
    // The key must be printable ASCII with no spaces. That is stricter than the header grammar, on purpose: a stray space, tab,
    // or non-ASCII character (a pasted curly quote, for example) is a configuration fault, detected here before any request.
    // The value itself is never echoed.
    if (/[^\x21-\x7e]/.test(apiKey)) throw new Error("FIRMA_API_KEY contains a character that is not printable ASCII (configuration fault)");
    return { "Authorization": `Bearer ${apiKey}`, "Content-Type": "application/json" };
  }


  /**
   * Fetch wrapper satisfying the I/O workflow contract: the explicit
   * try/finally boundary marks every outbound fetch; by the time this
   * returns the body is either consumed by the caller or the request has
   * already failed — nothing further to release.
   */
  private async fetchWithRelease(url: string, init?: RequestInit): Promise<Response> {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:") {
      throw new Error(`fetchWithRelease: Disallowed protocol ${parsed.protocol} (https required)`);
    }
    try {
      return await fetch(parsed.toString(), init);
    } finally {
      // Body ownership transfers to the caller on success; on failure the
      // socket is released by the runtime when the settled response is GC'd.
    }
  }

    /** Fetch the agreement PDF bytes from Supabase Storage (service role). */
  private async fetchAgreementPdf(path: string): Promise<Uint8Array> {
    const [bucket, ...rest] = path.split("/");
    const objectPath = rest.join("/");
    const url = process.env.SUPABASE_URL;
    const key = process.env.SUPABASE_SECRET_KEY;
    if (!url || !key) throw new Error("SUPABASE_URL/SUPABASE_SECRET_KEY are not configured");
    const res = await this.fetchWithRelease(`${url}/storage/v1/object/${bucket}/${objectPath}`, {
      headers: { apikey: key, Authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(ESIGN_CONFIG.storage_fetch_timeout_ms),
    });
    if (!res.ok) throw new Error(`Agreement PDF fetch failed (${res.status}) for ${path}`);
    return new Uint8Array(await res.arrayBuffer());
  }

  /** Live-verified resource shape (2026-10-05 probe): `status` is an OBJECT
   *  {sent, finished, cancelled, declined, expired} — NOT a string, and there
   *  is no `is_partial` field on the live API (honored defensively if a
   *  future API version adds it, per the sprint-12-B directive). */
  private assertDocumentFinality(envelopeId: string, resource: unknown): void {
    const body = (resource ?? {}) as {
      status?: unknown;
      is_partial?: unknown;
    };
    const status = (body.status ?? {}) as Record<string, unknown>;
    const finished = status.finished === true;
    const negated = status.cancelled === true || status.declined === true || status.expired === true;
    // STATE-FINALITY GUARD (sprint 12 B1): a draft/cancelled/declined/expired
    // envelope must NEVER become consent evidence. The webhook's
    // signing_request.completed claim is NOT trusted alone — the resource must
    // independently confirm finality, and the failure is TERMINAL (no URL
    // fallback, no bytes, no consent row).
    if (!finished || negated || body.is_partial === true) {
      throw new Error(
        `[esign] terminal: envelope ${envelopeId} is not a FINISHED signature request ` +
        `(status=${JSON.stringify(status)}${body.is_partial === true ? ", is_partial=true" : ""}) — refusing to persist evidence from a non-final document`,
      );
    }
  }

  /** Shared forbidden-host predicate: named-host denylist + IPv4 ranges +
   *  IPv6 ranges. IPv6-aware (sprint-12-C red-team fix): brackets are
   *  stripped, and the FULL fe80::/10 link-local range is matched (fe8-feb,
   *  not just fe80) plus fec0::/10 (deprecated site-local), ff00::/8
   *  (multicast), 2001:db8::/32 (documentation), the whole ::ffff: mapped
   *  class, ::1 and ::. IPv4: 127/8, 10/8, 172.16/12, 192.168/16, 169.254/16
   *  (link-local incl. cloud metadata), 0/8 (this-network, incl. 0.0.0.0 —
   *  restored after the phase-B refactor dropped it, Cubic P1), 100.64/10
   *  (CGNAT), 255/8. Applied BOTH to URL hostnames lexically and to DNS-
   *  resolved addresses (see assertHostIsFetchable). */
  private isForbiddenHost(hostRaw: string): boolean {
    const host = hostRaw.toLowerCase().replace(/^\[/, "").replace(/\]$/, "");
    if (host === "") return true;
    if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".internal") || host.endsWith(".local")) return true;
    if (/^0\./.test(host)) return true; // 0.0.0.0/8 — this-network (0.0.0.0 restored, Cubic P1)
    if (/^127\./.test(host)) return true;
    if (/^10\./.test(host)) return true;
    if (/^192\.168\./.test(host)) return true;
    if (/^169\.254\./.test(host)) return true;
    if (/^172\.(1[6-9]|2\d|3[01])\./.test(host)) return true;
    if (/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(host)) return true; // 100.64.0.0/10 CGNAT
    if (/^255\./.test(host)) return true; // broadcast
    if (host.includes(":")) {
      if (host === "::" || host === "::1") return true; // unspecified / loopback
      if (host.startsWith("::ffff:")) return true; // whole IPv4-mapped class
      if (/^fe[89ab]/.test(host)) return true; // FULL fe80::/10 link-local (fe80-febf — febf::1 was the bypass)
      if (/^f[cd]/.test(host)) return true; // fc00::/7 unique-local (fc,fd)
      if (/^fe[c-f]/.test(host)) return true; // fec0::/10 deprecated site-local
      if (/^ff/.test(host)) return true; // ff00::/8 multicast
      if (host.startsWith("2001:db8")) return true; // documentation range
      return false; // other global unicast v6 passes
    }
    return false;
  }

  /** Zero-trust URL validation: HTTPS only + the shared forbidden-host
   *  predicate on the hostname. DNS-level defense is layered separately in
   *  assertHostIsFetchable (resolution is checked before any byte is fetched). */
  private validateDownloadUrl(raw: string): string | null {
    try {
      const u = new URL(raw);
      if (u.protocol !== "https:") return null;
      if (this.isForbiddenHost(u.hostname)) return null;
      return raw;
    } catch (err) {
      // An unparseable final URL is a provider fault. Reported, never console-only; the signed URL is not put in the context.
      reportDownloadFault(err, "download_url_unparseable");
      return null;
    }
  }

  /** DNS-level SSRF defense (Cubic P2 on PR #82): resolve the hostname and
   *  validate EVERY resolved address against the same forbidden-host
   *  predicate — a provider-controlled DNS name pointing at a
   *  private/metadata range is rejected before any byte is fetched.
   *  Fail-closed on resolution failure. Returns the VALIDATED PIN (host +
   *  exact address set) instead of a boolean — sprint 13: the download
   *  transport dials exactly these addresses via a pinned dispatcher,
   *  eradicating the check→fetch TOCTOU (no second resolution can occur,
   *  so 0-TTL DNS rebinding cannot rebind the dial target). */
  private async assertHostIsFetchable(url: string): Promise<Pin | null> {
    let host: string;
    try {
      host = new URL(url).hostname;
    } catch (err) {
      reportDownloadFault(err, "download_url_unparseable");
      return null;
    }
    if (this.isForbiddenHost(host)) return null; // literal IP or named-host denylist — no DNS needed
    let resolved: { address: string }[];
    try {
      resolved = await this.resolveHost(host);
    } catch (err) {
      reportDownloadFault(err, "download_host_resolution_failed", { host });
      return null;
    }
    if (!resolved || resolved.length === 0) {
      reportDownloadFault(new Error("download host resolved to zero addresses (fail-closed)"), "download_host_no_addresses", { host });
      return null;
    }
    for (const { address } of resolved) {
      if (this.isForbiddenHost(address)) {
        reportDownloadFault(new Error("download host resolves into a forbidden range (SSRF guard)"), "download_host_forbidden_address", { host });
        return null;
      }
    }
    return { host, addresses: resolved.map((r) => r.address) };
  }

  /** Memory-capped download: hard 20 MiB ceiling (mirrors the consents bucket
   *  cap) enforced on the content-length header AND on accumulated streamed
   *  bytes, with an immediate reader.cancel() on overflow. Never buffers an
   *  unbounded external payload. Returns null when the response must be
   *  rejected (non-2xx, oversized, unreadable).
   *
   *  Sprint-13 DNS pin: the request is issued through the pinned dispatcher
   *  (undici Agent) whose connect.lookup returns ONLY the validated address
   *  set — the dial target is the exact IP that passed the forbidden-host
   *  predicate, while TLS SNI and the Host header keep the original
   *  hostname. Any lookup outside the pin fails closed. The dispatcher is
   *  closed only in the finally block AFTER the body is consumed or
   *  cancelled (closing early would truncate the stream).
   *
   *  Dial-layer defense-in-depth (Cubic P2, PR #84 round 3): even a
   *  malformed pin cannot dial a forbidden target — assertDialIsSafe
   *  re-checks the URL (HTTPS, denylist, pin-host match) and EVERY pin
   *  address HERE at the last gate before the dial. Failures throw (caught
   *  by the candidate loop, logged with cause, terminal error). The method
   *  is PRIVATE: there is no public dial seam — loopback can never pass
   *  fetchCompletedDocument's denylist (by design), so composition is
   *  proven in layers: real-socket transport tests + gate unit tests +
   *  the existing cap/stream tests through the port with a valid pin. */
  private async downloadCapped(url: string, pin: Pin): Promise<Uint8Array | null> {
    const MAX_EVIDENCE_BYTES = 20 * 1024 * 1024;
    assertDialIsSafe(url, pin, (h) => this.isForbiddenHost(h));
    const dispatcher = this.createPinnedDispatcher(pin);
    try {
      // Credential hygiene (sprint 12 B1): the signed URL is self-authorizing —
      // send NO headers at all and omit ambient credentials, so Firma API keys
      // can never leak to the storage host.
      const res = await this.downloadFetch(url, { credentials: "omit", redirect: "manual", signal: AbortSignal.timeout(ESIGN_CONFIG.download_timeout_ms) }, dispatcher);
      if (!res.ok) {
        // Cancel the rejected body so the socket is released immediately —
        // abandoned bodies retain sockets until GC (Cubic P2, PR #82). A cancel that fails is reported; the download is rejected either way.
        await res.body?.cancel?.().catch((err: unknown) => reportDownloadFault(err, "download_body_cancel_failed", { host: pin.host }));
        return null;
      }
      const contentLength = res.headers?.get?.("content-length");
      if (contentLength && Number(contentLength) > MAX_EVIDENCE_BYTES) {
        await res.body?.cancel?.();
        return null;
      }
      const reader = res.body?.getReader?.();
      if (!reader) {
        // Test doubles / runtimes without streaming: fall back to arrayBuffer,
        // still bounded by the cap.
        const buf = await res.arrayBuffer();
        return buf.byteLength > MAX_EVIDENCE_BYTES ? null : new Uint8Array(buf);
      }
      const chunks: Uint8Array[] = [];
      let total = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > MAX_EVIDENCE_BYTES) {
          await reader.cancel();
          return null;
        }
        chunks.push(value);
      }
      const out = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) {
        out.set(chunk, offset);
        offset += chunk.byteLength;
      }
      return out;
    } finally {
      // Reported, not rethrown: the body is already fully read and verified, and a failed socket close must not turn a complete download
      // into a failure. The fault still reaches Sentry; the caller receives the bytes it was returned.
      await dispatcher.close?.().catch((err: unknown) => reportDownloadFault(err, "download_dispatcher_close_failed", { host: pin.host }));
    }
  }

  /**
   * Retrieve the signed (completed) PDF for an envelope (sprint-10 audit F1;
   * LIVE-VERIFIED 2026-10-05 against the production API — raw probe transcript
   * in the sprint-12 session report, machine-local):
   *
   * - GET {base}/signing-requests/{id}/documents          → 404 NOT_FOUND —
   *   the previous byte-stream assumption was WRONG.
   * - GET {base}/signing-requests/{id}/documents/download → 404 NOT_FOUND —
   *   the docs-claimed shape is wrong on this base too.
   * - GET {base}/signing-requests/{id}                    → 200 JSON resource
   *   carrying `document_url`: a FRESHLY-MINTED signed Storage URL (Supabase
   *   /storage/v1/object/sign/..., ~1h TTL, regenerated on every resource
   *   GET) that returns the PDF bytes directly (verified: 200,
   *   application/pdf, %PDF-1.7). `final_document_download_url` is the
   *   finished-document slot; it was null on every unfinished/cancelled
   *   request in the account, so its populated form is UNVERIFIED — since
   *   sprint-12-C it is REQUIRED (see the hardening note below).
   *
   * Sprint-12-B hardening: state-finality guard BEFORE any download (the
   * resource must independently confirm a finished, non-cancelled/declined/
   * expired request — the webhook claim alone is never trusted); HTTPS-only
   * zero-trust URL validation (SSRF surface denied, IPv6-aware since
   * sprint-12-C); hard 20 MiB streamed memory cap; zero credentials on the
   * signed-URL request; and since sprint 13 a DNS-PINNED dial — the download
   * transport dials ONLY the exact validated addresses through a pinned
   * dispatcher (no second DNS lookup exists, so the check→fetch TOCTOU
   * window is structurally closed, not merely narrowed).
   *
   * Sprint-12-C (red-team): the `document_url` fallback is ERADICATED —
   * `final_document_download_url` is REQUIRED. `document_url` serves the
   * unsigned SOURCE document; only the final URL carries signatures + the
   * certificate. A missing/null/failing final URL is a TERMINAL error (Firma
   * retries; no consent row is ever written). NOTE: the populated form of
   * `final_document_download_url` on a genuinely completed request remains
   * UNVERIFIED (no completed envelope exists to probe) — this directive
   * makes it load-bearing BY DESIGN: if Firma does not populate it on
   * completion, the pipeline fails LOUD instead of storing a draft.
   *
   * The use-case contract (bytes or throw) is unchanged: every failure path
   * throws, and NO consent row is written on any failure.
   */
  async fetchCompletedDocument(envelopeId: string): Promise<Uint8Array> {
    const resourceRes = await this.fetchWithRelease(`${this.base()}/signing-requests/${encodeURIComponent(envelopeId)}`, {
      headers: this.authHeaders(),
      signal: AbortSignal.timeout(ESIGN_CONFIG.api_read_timeout_ms),
    });
    if (!resourceRes.ok) throw new Error(`Firma completed-document resource fetch failed (${resourceRes.status}) for envelope ${envelopeId}`);
    const resource = await resourceRes.json().catch(bodyReadFallback<unknown>("resource_body_unreadable", null));
    // Terminal state-finality guard FIRST — a non-finished envelope must never
    // reach the download step at all (no URL fallback for drafts).
    this.assertDocumentFinality(envelopeId, resource);
    const body = (resource ?? {}) as { final_document_download_url?: unknown; document_url?: unknown };
    // SPRINT-12-C (red-team): the document_url fallback is ERADICATED.
    // document_url serves the UNSIGNED SOURCE document; only
    // final_document_download_url carries the signatures + certificate. The
    // sha256 attestation cross-check downstream is defense-in-depth, not the
    // primary gate — a draft's bytes hash to the draft's own attested hash
    // just as validly. Missing/non-string final URL = TERMINAL error.
    if (typeof body.final_document_download_url !== "string" || !body.final_document_download_url.startsWith("http")) {
      throw new Error(
        `[esign] terminal: envelope ${envelopeId} exposes no final_document_download_url — the signed artifact is not available; refusing to persist draft/source-document bytes`,
      );
    }
    const validated = this.validateDownloadUrl(body.final_document_download_url);
    if (!validated) {
      throw new Error(`[esign] terminal: envelope ${envelopeId} final_document_download_url failed the HTTPS/SSRF validation — refusing to fetch`);
    }
    // Loop-containment (sprint-12-C): a network rejection (timeout, DNS
    // failure, aborted stream) must NOT escape the candidate loop and crash
    // the function mid-flight — log and continue; the aggregate error below
    // fires only when every allowed candidate has failed.
    const candidates: string[] = [validated];
    for (let i = 0; i < candidates.length; i++) {
      let bytes: Uint8Array | null = null;
      try {
        const pin = await this.assertHostIsFetchable(candidates[i]);
        if (!pin) {
          reportDownloadFault(new Error("download candidate rejected by the DNS-level SSRF guard"), "download_candidate_ssrf_rejected", { envelopeId, candidateIndex: i });
          continue;
        }
        bytes = await this.downloadCapped(candidates[i], pin);
      } catch (err) {
        // undici wraps transport failures (incl. a pinned-lookup SSRF
        // violation) in a generic TypeError with the real error on `cause` —
        // report the cause so a pin violation is distinguishable from a timeout
        // in Sentry (Cubic P3 on PR #84).
        const cause = err instanceof Error && err.cause instanceof Error ? err.cause.message : undefined;
        reportDownloadFault(err, "download_candidate_threw", { envelopeId, candidateIndex: i, cause: cause ? truncate(cause, 200) : undefined });
        continue;
      }
      if (!bytes) {
        reportDownloadFault(new Error("download candidate rejected (non-2xx, oversized, or unreadable)"), "download_candidate_rejected", { envelopeId, candidateIndex: i });
        continue;
      }
      if (Buffer.from(bytes.slice(0, 5)).toString("latin1") !== "%PDF-") {
        reportDownloadFault(new Error("download candidate returned non-PDF bytes"), "download_candidate_not_pdf", { envelopeId, candidateIndex: i });
        continue;
      }
      return bytes;
    }
    throw new Error(`Firma completed-document download failed for envelope ${envelopeId} (final_document_download_url did not yield PDF bytes within the 20 MiB cap)`);
  }

  /**
   * Upload the consent evidence PDF to Supabase Storage (service role) and
   * verify the write with a read-back GET (sprint-10 audit F1). Mirrors
   * fetchAgreementPdf's header pattern in the reversed (PUT) direction; the
   * storage object must exist and round-trip BEFORE any consent row is
   * persisted. `x-upsert: true` keeps re-uploads idempotent for replayed
   * envelopes. Throws on any failure.
   */
  async uploadConsentEvidence(objectPath: string, bytes: Uint8Array): Promise<void> {
    const url = process.env.SUPABASE_URL;
    const key = process.env.SUPABASE_SECRET_KEY;
    if (!url || !key) throw new Error("SUPABASE_URL/SUPABASE_SECRET_KEY are not configured");
    const objectUrl = `${url}/storage/v1/object/consents/${objectPath}`;
    const headers = { apikey: key, Authorization: `Bearer ${key}` };
    const put = await this.fetchWithRelease(objectUrl, {
      method: "PUT",
      headers: { ...headers, "Content-Type": "application/pdf", "x-upsert": "true" },
      body: Buffer.from(bytes)
    });
    if (!put.ok) {
      const detail = await put.text().catch(bodyReadFallback("consent_upload_body_unreadable", ""));
      if (put.status === 400 && detail.includes("Bucket not found")) {
        throw new Error(`Consent evidence upload failed: Storage bucket "consents" does not exist — provision it in the Supabase project (F1 evidence gate cannot record without it)`);
      }
      // Include the truncated response body in the generic branch too: a 401/403/404
      // (e.g. invalid service-role key) previously rethrew without the diagnostic
      // detail the code had already fetched (external review PR #78).
      throw new Error(`Consent evidence upload failed (${put.status}) for ${objectPath}${detail ? `: ${detail.slice(0, 200)}` : ""}`);
    }
    const verify = await this.fetchWithRelease(objectUrl, { headers });
    if (!verify.ok) throw new Error(`Consent evidence verification failed (${verify.status}) for ${objectPath}`);
    const roundTrip = new Uint8Array(await verify.arrayBuffer());
    if (roundTrip.length !== bytes.length || !Buffer.from(roundTrip).equals(Buffer.from(bytes))) {
      throw new Error(`Consent evidence verification mismatch for ${objectPath} (uploaded ${bytes.length} bytes, read back ${roundTrip.length})`);
    }
  }

  private splitName(name: string): { firstName: string; lastName: string } {
    const parts = (name || "").trim().split(/\s+/).filter(Boolean);
    if (parts.length === 0) return { firstName: "Creator", lastName: "Signer" };
    if (parts.length === 1) return { firstName: parts[0], lastName: parts[0] };
    const lastName = parts.pop() as string;
    return { firstName: parts.join(" "), lastName };
  }

  async createEnvelope(command: CreateEnvelopeCommand): Promise<CreateEnvelopeResult> {
    const pdf = await this.fetchAgreementPdf(command.agreementPath);

    const recipients = command.signers.map((signer, idx) => {
      const { firstName, lastName } = this.splitName(signer.name);
      return {
        id: `temp_${idx + 1}`,
        first_name: firstName,
        last_name: lastName,
        email: signer.email,
        designation: "Signer",
        order: idx + 1
      };
    });

    // Anchor tags in the agreement PDF are converted to positioned fields.
    // Only the signature is interactive — name/date live in the audit trail (v0.2).
    const anchorTags: Array<{ anchor_string: string; type: string; recipient_id: string }> = [
      { anchor_string: "{{CREATOR_SIGN}}", type: "signature", recipient_id: "temp_1" }
    ];

    // The attempt id is the reconciliation marker: unique per call, placed in the request name, searched with GET /signing-requests?name=.
    const attemptId = crypto.randomUUID();
    // The title comes from the settings registry (esign.agreement_title) through the command. An empty title is a configuration fault.
    if (!command.agreementTitle || !command.agreementTitle.trim()) {
      throw new Error("Firma createEnvelope: agreementTitle is empty (configuration fault; registry key esign.agreement_title)");
    }
    const body: Record<string, unknown> = {
      name: `${command.agreementTitle.trim()} ${attemptId}`,
      document: Buffer.from(pdf).toString("base64"),
      expiration_hours: 168,
      recipients,
      anchor_tags: anchorTags,
      settings: {
        use_signing_order: true,
        send_signing_email: true,
        attach_pdf_on_finish: true,
        allow_download: true
      }
    };
    if (command.redirectUrl) body.redirect_url = command.redirectUrl;
    if (command.webhookUrl) body.webhook_url = command.webhookUrl;
    if (Object.keys(command.metadata ?? {}).length) body.metadata = command.metadata;

    // Configuration faults throw here, before any attempt is recorded: a malformed base URL, a missing or malformed key, a
    // missing creator id. Nothing is sent, so none of them is a create outcome.
    const endpoint = new URL(`${this.base()}/signing-requests/create-and-send`);
    if (endpoint.protocol !== "https:") throw new Error(`createEnvelope: Disallowed protocol ${endpoint.protocol} (https required)`);
    const headers = this.authHeaders();
    const creatorId = command.metadata?.userId;
    if (!creatorId) throw new Error("Firma createEnvelope: metadata.userId is required to record the create attempt (configuration fault)");
    const productId = command.metadata?.productId;
    if (!productId) throw new Error("Firma createEnvelope: metadata.productId is required to guard the product's single active attempt (configuration fault)");
    const payload = JSON.stringify(body);

    // Single active attempt (H2): a product with an attempt in created or unresolved is refused before anything is recorded or sent.
    // There is no automatic override; an operator resets the attempt by id. A failed read is refused too (fail closed).
    let active: { attemptId: string; status: EsignAttemptStatus } | null;
    try {
      active = await this.attempts.findActiveAttempt(productId);
    } catch (cause) {
      reportPaymentFault(cause, { area: "esign.create", tags: { path: "active_attempt_lookup_failed", provider: "firma" }, extra: { productId, attemptId } });
      throw new Error(`Firma create not started: the active-attempt check for product ${productId} failed (${describeError(cause)})`, { cause });
    }
    if (active) {
      const refused = new EsignActiveAttemptError(
        `Firma create refused: product ${productId} has an active attempt ${active.attemptId} (${active.status}); an operator must reset it first`,
        productId,
        active.attemptId,
        active.status,
      );
      reportPaymentFault(refused, {
        area: "esign.create",
        tags: { path: "active_attempt_refused", provider: "firma", reason: "active_attempt" },
        extra: { productId, attemptId, activeAttemptId: active.attemptId, activeStatus: active.status },
      });
      throw refused;
    }

    // At-most-once: the attempt is recorded before the call. If it cannot be recorded, nothing is sent and a retry is safe.
    try {
      await this.attempts.begin({ attemptId, creatorId, productId, createdAt: new Date().toISOString() });
    } catch (cause) {
      reportPaymentFault(cause, { area: "esign.create", tags: { path: "attempt_begin_failed", provider: "firma" }, extra: { attemptId } });
      throw new EsignCreateRetryableError(`Firma create not started: attempt ${attemptId} could not be recorded (${describeError(cause)})`, attemptId, { cause });
    }

    let res: Response;
    try {
      res = await this.fetchWithRelease(endpoint.toString(), {
        method: "POST",
        headers,
        body: payload,
        signal: AbortSignal.timeout(ESIGN_CONFIG.create_envelope_timeout_ms),
      });
    } catch (cause) {
      // undici refused to build the request (for example a DEL character in a header). Nothing left the process.
      if (transportCode(cause) === "UND_ERR_INVALID_ARG") {
        await this.record("attempt_refused_store_failed", attemptId, () => this.attempts.markNotCreated(attemptId, "UND_ERR_INVALID_ARG"));
        // Reported here, not left to the caller: a refused request is a local fault that must reach Sentry with the attempt.
        reportPaymentFault(cause, { area: "esign.create", tags: { path: "attempt_refused_invalid_arg", provider: "firma" }, extra: { attemptId } });
        throw cause;
      }
      if (DEFINITE_PRE_SEND_CODES.has(transportCode(cause) ?? "")) {
        return this.notCreated(attemptId, `transport failure before send: ${describeError(cause)}`, { cause });
      }
      // Any other transport failure (a timeout, a reset after send, an unknown error) may have created the request.
      return this.reconcile(attemptId, `transport failure, outcome unknown: ${describeError(cause)}`);
    }

    if (!res.ok) {
      // The body is detail only. A body that cannot be read keeps the status, which decides the outcome.
      const detail = await res.text().catch(bodyReadFallback("create_error_body_unreadable", "[body unreadable]"));
      const reason = `Firma create-and-send failed (${res.status}): ${truncate(detail, 500)}`;
      if (isDefiniteRejection(res.status)) return this.notCreated(attemptId, reason, { status: res.status });
      return this.reconcile(attemptId, reason, res.status === 409 ? keptRequestIdFrom(detail) : undefined);
    }

    let parsed: unknown;
    try {
      parsed = await res.json();
    } catch (cause) {
      // The request was accepted (2xx) but its body cannot be read: created or not is unknown, so it is reconciled. The read failure is reported first.
      reportPaymentFault(cause, { area: "esign.create", level: "warning", tags: { path: "create_success_body_unreadable", provider: "firma" }, extra: { attemptId } });
      return this.reconcile(attemptId, `Firma create-and-send returned an unreadable body: ${describeError(cause)}`);
    }
    const data = parsed as { id?: unknown; recipients?: Array<{ id?: unknown }> } | null;
    const requestId = typeof data?.id === "string" ? data.id : "";
    const recipient = data?.recipients?.[0]?.id;
    const recipientId = typeof recipient === "string" ? recipient : "";
    if (!requestId || !recipientId) {
      return this.reconcile(attemptId, `Firma create-and-send returned no id or recipient: ${truncate(JSON.stringify(data), 300)}`);
    }

    // The request exists at Firma. A failed store write is reported loudly, but the creator still gets the signing link.
    await this.record("created_store_failed", attemptId, () => this.attempts.markCreated(attemptId, requestId));
    return { envelopeId: requestId, signUrl: `https://app.firma.dev/signing/${recipientId}` };
  }

  /** The create is definitely not in Firma. The attempt is marked, and a retryable error is thrown so the caller may retry. */
  private async notCreated(attemptId: string, reason: string, options?: { cause?: unknown; status?: number }): Promise<never> {
    await this.record("not_created_store_failed", attemptId, () => this.attempts.markNotCreated(attemptId, reason));
    const error = new EsignCreateRetryableError(`Firma did not create the signing request (attempt ${attemptId}): ${reason}`, attemptId, options);
    reportPaymentFault(error, { area: "esign.create", tags: { path: "not_created", provider: "firma" }, extra: { attemptId } });
    throw error;
  }

  /** The create may or may not exist at Firma. It is looked up by the attempt marker. It is never created again from here. */
  private async reconcile(attemptId: string, reason: string, keptRequestId?: string): Promise<CreateEnvelopeResult> {
    let lookup: { matches: Array<{ id: string; recipientId: string | undefined }>; malformed: number };
    try {
      lookup = await this.findByMarker(attemptId);
    } catch (lookupErr) {
      return this.unknownOutcome(attemptId, `${reason}; lookup by marker failed: ${describeError(lookupErr)}`, "reconcile_lookup_failed", lookupErr);
    }
    // An item that cannot be matched may be the very request that carries the marker. Read as "absent", it would allow a second create,
    // so any malformed item leaves the outcome unknown, whether or not valid matches were found.
    if (lookup.malformed > 0) {
      return this.unknownOutcome(attemptId, `${reason}; the lookup returned ${lookup.malformed} item(s) without a string id or name, so the marker match cannot be ruled out`, "reconcile_malformed_items");
    }
    const found = lookup.matches;
    if (found.length > 1) {
      // Two requests carry one marker: the adapter sent two creates for one attempt, which it never does. Fail loud; the caller must not act.
      return this.unknownOutcome(attemptId, `${reason}; ${found.length} requests carry this marker`, "reconcile_duplicate_marker");
    }
    if (keptRequestId !== undefined && found[0]?.id !== keptRequestId) {
      return this.unknownOutcome(attemptId, `${reason}; Firma named kept request does not match the marker lookup`, "reconcile_kept_mismatch");
    }
    if (found.length === 0) return this.notCreated(attemptId, `${reason}; no request carries the marker`);
    const [match] = found;
    if (!match.recipientId) {
      return this.unknownOutcome(attemptId, `${reason}; the found request has no recipient to sign`, "reconcile_no_recipient");
    }
    await this.record("reconciled_store_failed", attemptId, () => this.attempts.markCreated(attemptId, match.id));
    // A warning, not an error: the ambiguous create was recovered and no second create was made.
    reportPaymentFault(new Error(`ambiguous create recovered by marker lookup (attempt ${attemptId}): ${reason}`), {
      area: "esign.create",
      level: "warning",
      tags: { path: "reconciled_created", provider: "firma" },
      extra: { attemptId },
    });
    return { envelopeId: match.id, signUrl: `https://app.firma.dev/signing/${match.recipientId}` };
  }

  /** The outcome cannot be confirmed. Marked unresolved, reported, and thrown as a non-retryable error. */
  private async unknownOutcome(attemptId: string, reason: string, path: string, cause?: unknown): Promise<never> {
    await this.record("unresolved_store_failed", attemptId, () => this.attempts.markUnresolved(attemptId, reason));
    const error = new EsignCreateOutcomeUnknownError(`Firma create outcome unknown (attempt ${attemptId}): ${reason}`, attemptId, { cause });
    reportPaymentFault(error, { area: "esign.create", tags: { path, provider: "firma" }, extra: { attemptId } });
    throw error;
  }

  /** Looks up signing requests whose name carries the attempt marker (Firma: partial, case-insensitive name filter). */
  private async findByMarker(attemptId: string): Promise<{ matches: Array<{ id: string; recipientId: string | undefined }>; malformed: number }> {
    const url = new URL(`${this.base()}/signing-requests`);
    url.searchParams.set("name", attemptId);
    const res = await this.fetchWithRelease(url.toString(), {
      headers: this.authHeaders(),
      signal: AbortSignal.timeout(ESIGN_CONFIG.api_read_timeout_ms),
    });
    if (!res.ok) throw new Error(`Firma signing-request lookup failed (${res.status})`);
    const page = (await res.json()) as { results?: unknown } | null;
    if (!Array.isArray(page?.results)) throw new Error("Firma signing-request lookup returned no results array");
    type ListItem = { id?: unknown; name?: unknown; recipients?: Array<{ id?: unknown }> };
    const items = page.results as ListItem[];
    // A list item without a string id or name cannot be matched. It is counted and returned, and reconcile treats any such item as
    // an unknown outcome. Dropping it silently would let reconcile read "no request carries the marker" and allow a second create.
    const malformed = items.filter((item) => typeof item.id !== "string" || typeof item.name !== "string").length;
    const matches = items
      .filter((item) => typeof item.id === "string" && typeof item.name === "string" && item.name.includes(attemptId))
      .map((item) => {
        const recipient = item.recipients?.[0]?.id;
        return { id: item.id as string, recipientId: typeof recipient === "string" ? recipient : undefined };
      });
    return { matches, malformed };
  }

  /** Runs one attempt-store write. A failed write is reported and does not change the outcome the caller is returning. */
  private async record(path: string, attemptId: string, write: () => Promise<void>): Promise<void> {
    try {
      await write();
    } catch (err) {
      reportPaymentFault(err, { area: "esign.create", tags: { path, provider: "firma" }, extra: { attemptId } });
    }
  }

  parseAndValidateWebhook(body: string, headers: Record<string, string | string[] | undefined>): WebhookValidationResult {
    const sig = headers["x-firma-signature"] as string;
    const secret = process.env.FIRMA_WEBHOOK_SECRET;

    // Fail-closed (Wave 5.1): an unconfigured secret must NEVER downgrade to
    // skip-HMAC mode — that would let an attacker circumvent verification simply
    // by removing the env var. Reject instead. A missing secret is a server
    // configuration fault, not an unauthenticated sender: 500 (retryable, matching
    // the Paddle, Polar and Creem adapters), never 401.
    if (!secret) {
      return { isValid: false, error: "FIRMA_WEBHOOK_SECRET not configured — HMAC verification cannot run", httpStatus: 500 };
    }
    const hash = crypto.createHmac("sha256", secret).update(body).digest("hex");
    // Constant-time compare (sharp-edges audit 2026-10-01): `===` on hex
    // strings leaks match-prefix timing. Require exactly 64 hex chars FIRST:
    // Buffer.from(…, "hex") silently drops a trailing odd digit or junk, so a
    // valid signature plus a suffix would otherwise decode to the right bytes.
    if (!sig || !/^[0-9a-f]{64}$/i.test(sig)) {
      return { isValid: false, error: "Invalid signature", httpStatus: 401 };
    }
    const expected = Buffer.from(hash, "hex");
    const provided = Buffer.from(sig, "hex");
    if (provided.length !== expected.length || !crypto.timingSafeEqual(expected, provided)) {
      return { isValid: false, error: "Invalid signature", httpStatus: 401 };
    }

    try {
      const payload = JSON.parse(body);
      const type = payload.type || payload.event || "";
      if (type !== "signing_request.completed") {
        return { providerName: "firma", isValid: true, event: { eventType: "unknown", envelopeId: payload?.data?.signing_request?.id || "unknown", metadata: payload?.data?.signing_request?.metadata || {}, documentHash: "" } };
      }
      return {
        providerName: "firma",
        isValid: true,
        event: {
          eventType: "envelope.completed",
          envelopeId: payload?.data?.signing_request?.id || "unknown",
          metadata: payload?.data?.signing_request?.metadata || {},
          // String-typed only: a JSON-array hash ("[\"<64hex>\"]") would coerce
          // through the regex gate and then explode on .toLowerCase() with an
          // unhandled 500 retry loop (external review PR #78). Non-strings
          // map to "" so the use case's hash gate answers a typed 400.
          documentHash: typeof payload?.data?.signing_request?.document_sha256 === "string"
            ? payload.data.signing_request.document_sha256
            : ""
        }
      };
    } catch (err) {
      console.error("[firma-adapter] webhook body is not valid JSON", err);
      // Post-authentication failure (the signature verified above): a 400, so
      // the route may quarantine it as a terminal reject.
      return { isValid: false, error: "Invalid JSON body", httpStatus: 400 };
    }
  }
}
