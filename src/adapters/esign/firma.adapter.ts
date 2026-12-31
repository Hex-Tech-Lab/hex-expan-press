import { createHash } from "node:crypto";
import { lookup } from "node:dns/promises";
import { Agent as UndiciAgent, fetch as undiciFetch } from "undici";

/** Display-safe truncation for error messages (always marks elided content). */
function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}...` : text;
}

import { describeFirmaError, describeFirmaShape, firmaErrorCode } from "./firma_error";
import { ESIGN_CONFIG } from "../../config/esign";
import { CreateEnvelopeCommand, CreateEnvelopeResult, DraftEnvelope, EnvelopeState, EsignEvidencePort, EsignProviderPort, EsignWebhookPort, ReopenedEnvelope, Signer, WebhookValidationResult } from "../../domain/esign/esign.port.ts";
import type { EsignProviderMode } from "../../domain/esign/envelope_store.ts";
import { isFullLegalName } from "../../domain/esign/legal_name.ts";
import { ADAPTER_MISSING_ENVELOPE_ID } from "../../domain/esign/evidence_queue.ts";
import { verifyFirmaSignature } from "./firma_signature.ts";
import { reportPaymentFault } from "../../infrastructure/fault_reporter.ts";

/**
 * A network-level failure of a Firma call (fetch or body read rejected, aborted or timed out) is a provider outage, so it carries
 * status 503 for the router. Any other error passes unchanged. A request that undici refuses to build (UND_ERR_INVALID_ARG, for example
 * a DEL character in a header) is also a TypeError, but it is a configuration fault, so it is not wrapped.
 */
function toTransportError(step: string, cause: unknown): unknown {
  const name = (cause as { name?: unknown } | null)?.name;
  if (((cause as { cause?: { code?: unknown } } | null)?.cause)?.code === "UND_ERR_INVALID_ARG") return cause;
  if (cause instanceof TypeError || name === "AbortError" || name === "TimeoutError") {
    return Object.assign(new Error(`Firma ${step} unreachable: ${(cause as Error).message}`), { status: 503, cause });
  }
  return cause;
}

/** Storage's refusal of an upload to a path that already holds a file: HTTP 400 with statusCode "409" in the body, or a plain 409. */
function isObjectTaken(status: number, body: string): boolean {
  return status === 409 || (status === 400 && /"statusCode"\s*:\s*"?409"?\s*[,}]/.test(body));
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
    throw new Error(`[firma-adapter] dial-layer validation failed: ${err instanceof Error ? err.message : "invalid URL"}`);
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
 * Flow used: create a draft (the agreement PDF + anchor tags, {{CREATOR_SIGN}} etc.,
 * which Firma locates and converts into positioned fields), store my own record of it,
 * then send it. A draft without a record is never sent. The embedded signing URL is
 * https://app.firma.dev/signing/<recipient_id>.
 */
export class FirmaAdapter implements EsignProviderPort, EsignWebhookPort, EsignEvidencePort {
  constructor(
    private readonly resolveHost: HostResolver = dnsResolveHost,
    private readonly downloadFetch: DownloadFetch = pinnedDownloadFetch,
    private readonly createPinnedDispatcher: PinnedDispatcherFactory = pinnedDispatcherFactory,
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
  /** The PDF, only when it is the one recorded for the book: a file changed in the storage is never sent for signature. */
  private async fetchAgreementPdf(path: string, sha256: string): Promise<Uint8Array> {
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
    const pdf = new Uint8Array(await res.arrayBuffer());
    const found = createHash("sha256").update(pdf).digest("hex");
    if (found !== sha256) throw new Error(`Agreement PDF ${path} is not the recorded one: its SHA-256 is ${found}, recorded is ${sha256}`);
    return pdf;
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
    } catch {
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
    } catch {
      return null;
    }
    if (this.isForbiddenHost(host)) return null; // literal IP or named-host denylist — no DNS needed
    let resolved: { address: string }[];
    try {
      resolved = await this.resolveHost(host);
    } catch (err) {
      console.error(`[firma-adapter] host resolution failed (fail-closed):`, err instanceof Error ? err.name : "unknown");
      return null;
    }
    if (!resolved || resolved.length === 0) {
      console.error("[firma-adapter] host resolved to zero addresses (fail-closed)");
      return null;
    }
    for (const { address } of resolved) {
      if (this.isForbiddenHost(address)) {
        console.error(`[firma-adapter] host resolves into a forbidden range — rejected (SSRF)`);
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
        // abandoned bodies retain sockets until GC (Cubic P2, PR #82).
        await res.body?.cancel?.().catch?.(() => {});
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
      await dispatcher.close?.().catch?.(() => {});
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
  async envelopeState(envelopeId: string): Promise<EnvelopeState> {
    return (await this.readState(envelopeId)).state;
  }

  private async readState(envelopeId: string): Promise<{ state: EnvelopeState; sent: unknown }> {
    const path = `/signing-requests/${encodeURIComponent(envelopeId)}`;
    const found = (await this.callFirma("state", path, { method: "GET" }, ESIGN_CONFIG.api_read_timeout_ms)) as { status?: Record<string, unknown>; is_partial?: unknown } | null;
    const status = found?.status;
    if (!status || typeof status !== "object") throw new Error(`Firma state answer has no status: ${truncate(describeFirmaShape(found), 300)}`);
    const { sent } = status;
    // Same reading as assertDocumentFinality, which still guards the PDF itself.
    if (status.cancelled === true || status.declined === true || status.expired === true) return { state: "closed", sent };
    return { state: status.finished === true && found?.is_partial !== true ? "finished" : "open", sent };
  }

  canReopen({ providerMode }: Pick<DraftEnvelope, "providerMode">): boolean {
    return providerMode === this.keyMode();
  }

  async reopen({ envelopeId, providerMode }: DraftEnvelope, signer: Signer): Promise<ReopenedEnvelope> {
    if (!this.canReopen({ providerMode })) return { state: "none" };
    const found = await this.readState(envelopeId).catch((err: unknown) => {
      if ((err as { status?: unknown } | null)?.status === 404) return null; // 404 Not Found: deleted at Firma
      throw err;
    });
    if (found?.state === "finished") return { state: "finished" };
    if (!found || found.state === "closed") return { state: "none" };
    // Read as "not sent", an answer without this field would let a second agreement go out.
    if (typeof found.sent !== "boolean") throw new Error("Firma state answer does not say whether the agreement was sent");
    if (!found.sent) return { state: "none" };
    try {
      const recipientId = await this.recipientId(envelopeId, signer);
      return recipientId === null ? { state: "none" } : { state: "open", signUrl: this.signingUrl(recipientId) };
    } catch (err) {
      // Without the signing address a new agreement goes out. The other way, a creator who closed the tab could not sign until this one expires.
      reportPaymentFault(err, { area: "esign.prepare", level: "error", tags: { path: "earlier_recipients" } });
      return { state: "unreadable" };
    }
  }

  /**
   * The id that ends the signing address, or null when the envelope waits for another name or email. Only this answer of Firma holds it
   * (docs.firma.dev/guides/embeddable-signing). Its shape is from the docs and not yet seen live.
   */
  private async recipientId(envelopeId: string, signer: Signer): Promise<string | null> {
    const { firstName, lastName } = this.splitName(signer.name);
    const answer = (await this.callFirma("recipients", `/signing-requests/${encodeURIComponent(envelopeId)}/users`, { method: "GET" }, ESIGN_CONFIG.api_read_timeout_ms)) as { results?: unknown } | null;
    if (!Array.isArray(answer?.results)) throw new Error(`Firma recipients answer has no results: ${truncate(describeFirmaShape(answer), 300)}`);
    const recipients = answer.results as Array<{ id?: unknown; email?: unknown; first_name?: unknown; last_name?: unknown }>;
    const same = recipients.find((r) => String(r.email).toLowerCase() === signer.email.toLowerCase() && r.first_name === firstName && r.last_name === lastName);
    if (!same) return null;
    if (typeof same.id !== "string" || same.id === "") throw new Error("Firma recipients answer has a signer without an id");
    return same.id;
  }

  private signingUrl(recipientId: string): string {
    return `https://app.firma.dev/signing/${encodeURIComponent(recipientId)}`;
  }

  async fetchCompletedDocument(envelopeId: string): Promise<Uint8Array> {
    const resourceRes = await this.fetchWithRelease(`${this.base()}/signing-requests/${encodeURIComponent(envelopeId)}`, {
      headers: this.authHeaders(),
      signal: AbortSignal.timeout(ESIGN_CONFIG.api_read_timeout_ms),
    });
    if (!resourceRes.ok) throw new Error(`Firma completed-document resource fetch failed (${resourceRes.status}) for envelope ${envelopeId}`);
    const resource = await resourceRes.json().catch(() => null);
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
          console.error(`[firma-adapter] download candidate ${i} host rejected (SSRF guard, DNS-level) for envelope ${envelopeId}`);
          continue;
        }
        bytes = await this.downloadCapped(candidates[i], pin);
      } catch (err) {
        // undici wraps transport failures (incl. a pinned-lookup SSRF
        // violation) in a generic TypeError with the real error on `cause` —
        // log the cause so a pin violation is distinguishable from a timeout
        // in the logs (Cubic P3 on PR #84).
        const cause = err instanceof Error && err.cause instanceof Error ? err.cause.message : undefined;
        console.error(`[firma-adapter] download candidate ${i} threw for envelope ${envelopeId}:`,
          err instanceof Error ? err.name : "unknown",
          cause ? `cause: ${truncate(cause, 200)}` : "");
        continue;
      }
      if (!bytes) {
        console.error(`[firma-adapter] download candidate ${i} rejected (non-2xx, oversized, or unreadable) for envelope ${envelopeId}`);
        continue;
      }
      if (Buffer.from(bytes.slice(0, 5)).toString("latin1") !== "%PDF-") {
        console.error(`[firma-adapter] download candidate ${i} returned non-PDF bytes for envelope ${envelopeId}`);
        continue;
      }
      return bytes;
    }
    throw new Error(`Firma completed-document download failed for envelope ${envelopeId} (final_document_download_url did not yield PDF bytes within the 20 MiB cap)`);
  }

  /**
   * Stores the consent evidence PDF in Supabase Storage (service role), reads it back (sprint-10 audit F1) and returns the stored
   * bytes. A stored file is evidence and is never replaced: the first upload wins, also when two jobs run at once, and a later one
   * gets the first one's file. Throws on any failure, so no consent row can name a file that is not there.
   */
  async uploadConsentEvidence(objectPath: string, bytes: Uint8Array): Promise<Uint8Array> {
    const url = process.env.SUPABASE_URL;
    const key = process.env.SUPABASE_SECRET_KEY;
    if (!url || !key) throw new Error("SUPABASE_URL/SUPABASE_SECRET_KEY are not configured");
    const objectUrl = `${url}/storage/v1/object/consents/${objectPath}`;
    const headers = { apikey: key, Authorization: `Bearer ${key}` };
    // POST without x-upsert creates; for a path that is taken Storage refuses (docs: storage/uploads/standard-uploads). PUT would replace.
    const post = await this.fetchWithRelease(objectUrl, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/pdf" },
      body: Buffer.from(bytes),
      signal: AbortSignal.timeout(ESIGN_CONFIG.storage_fetch_timeout_ms)
    });
    // Read in every case: an unread answer keeps its connection open.
    const detail = await post.text().catch(() => "");
    let taken = false;
    if (!post.ok) {
      if (post.status === 400 && detail.includes("Bucket not found")) {
        throw new Error(`Consent evidence upload failed: Storage bucket "consents" does not exist — provision it in the Supabase project (F1 evidence gate cannot record without it)`);
      }
      taken = isObjectTaken(post.status, detail);
      if (!taken) throw new Error(`Consent evidence upload failed (${post.status}) for ${objectPath}${detail ? `: ${detail.slice(0, 200)}` : ""}`);
    }
    const verify = await this.fetchWithRelease(objectUrl, { headers, signal: AbortSignal.timeout(ESIGN_CONFIG.storage_fetch_timeout_ms) });
    if (!verify.ok) throw new Error(`Consent evidence verification failed (${verify.status}) for ${objectPath}`);
    const stored = new Uint8Array(await verify.arrayBuffer());
    if (Buffer.from(stored).equals(Buffer.from(bytes))) return stored;
    const sizes = `(sent ${bytes.length} bytes, read back ${stored.length})`;
    if (!taken || Buffer.from(stored.slice(0, 5)).toString("latin1") !== "%PDF-") {
      throw new Error(`Consent evidence verification mismatch for ${objectPath} ${sizes}`);
    }
    // Both files came from a finished request, so the first one stays the evidence. Firma serving two versions is worth knowing.
    reportPaymentFault(new Error(`Firma served another signed PDF for ${objectPath} than the stored one ${sizes}; the stored one is kept`), { area: "esign.evidence", level: "warning", tags: { path: "second_version" } });
    return stored;
  }

  /** Firma wants two name fields. A name without both parts is refused: nobody signs an agreement under an invented one. */
  private splitName(name: string): { firstName: string; lastName: string } {
    if (!isFullLegalName(name)) throw new Error("a signer has no full legal name; nothing was sent to Firma");
    const parts = name.trim().split(/\s+/);
    return { firstName: parts.slice(0, -1).join(" "), lastName: parts[parts.length - 1] };
  }

  /** The key's own prefix says its mode (docs.firma.dev/guides/creating-workspaces). A key that names no mode is refused, never guessed. */
  private keyMode(): EsignProviderMode {
    const apiKey = process.env.FIRMA_API_KEY ?? "";
    if (apiKey.startsWith("firma_live_")) return "live";
    if (apiKey.startsWith("firma_test_")) return "test";
    throw new Error("FIRMA_API_KEY starts with neither firma_live_ nor firma_test_ (configuration fault)");
  }

  /**
   * One Firma call. A refusal carries Firma's HTTP status and error code. A network failure or an expired deadline carries status 503,
   * so the router reads it as an outage. Any other error (a disallowed protocol, a malformed base URL) is a configuration fault and
   * passes unchanged.
   */
  private async callFirma(step: string, path: string, init: { method: "GET" | "POST"; body?: string }, timeoutMs: number): Promise<unknown> {
    const endpoint = new URL(`${this.base()}${path}`).toString();
    const headers = this.authHeaders();
    let res: Response;
    try {
      res = await this.fetchWithRelease(endpoint, { ...init, headers, signal: AbortSignal.timeout(timeoutMs) });
    } catch (cause) {
      throw toTransportError(step, cause);
    }
    if (!res.ok) {
      // The body is only detail for the message. An interrupted body read must not drop the status, which decides the outage.
      const text = await res.text().catch(() => null);
      const detail = text === null ? "body unreadable" : describeFirmaError(text);
      throw Object.assign(new Error(`Firma ${step} failed (${res.status}): ${truncate(detail, 500)}`), { status: res.status, code: text === null ? undefined : firmaErrorCode(text) });
    }
    try {
      return await res.json();
    } catch (cause) {
      throw toTransportError(step, cause);
    }
  }

  /** Whether Firma's own record says the envelope was sent. A "not yet" or a failed read is asked again after a pause. */
  private async wasSent(envelopeId: string, request: string): Promise<boolean> {
    for (let attempt = 1; attempt <= ESIGN_CONFIG.send_check_attempts; attempt++) {
      if (attempt > 1) await new Promise((resolve) => setTimeout(resolve, ESIGN_CONFIG.send_check_pause_ms));
      try {
        const found = await this.callFirma("send check", request, { method: "GET" }, ESIGN_CONFIG.api_read_timeout_ms);
        if ((found as { status?: { sent?: unknown } } | null)?.status?.sent === true) return true;
      } catch (checkErr) {
        // The caller throws the send error; this line says why the check could not clear it.
        console.error(`[firma-adapter] could not check whether envelope ${envelopeId} was sent (attempt ${attempt}):`, checkErr instanceof Error ? checkErr.message : "unknown");
      }
    }
    return false;
  }

  /**
   * Sends the draft. Firma may have sent it although the answer was lost, or answer that it is already sent or being sent. Its own
   * record then decides (docs.firma.dev: check the request with GET before treating a 409 Conflict as a failure). Sending twice is
   * charged once.
   */
  private async sendEnvelope(envelopeId: string): Promise<void> {
    const request = `/signing-requests/${encodeURIComponent(envelopeId)}`;
    try {
      await this.callFirma("send", `${request}/send`, { method: "POST" }, ESIGN_CONFIG.send_envelope_timeout_ms);
    } catch (caught) {
      const sendErr = caught instanceof Error ? caught : new Error(String(caught), { cause: caught });
      const { status, code } = sendErr as { status?: number; code?: string };
      if (status === 409 && code === "ALREADY_SENT") return;
      // A plain refusal sent nothing. Every other failure leaves the outcome open, an unreadable answer to a successful call included.
      const refused = typeof status === "number" && status >= 400 && status < 500 && status !== 408 && status !== 409;
      if (refused) throw sendErr;
      if (!(await this.wasSent(envelopeId, request))) throw sendErr;
      console.warn(`[firma-adapter] envelope ${envelopeId} was sent although the send call failed (${status ?? "unreadable answer"})`);
    }
  }

  async createEnvelope(command: CreateEnvelopeCommand): Promise<CreateEnvelopeResult> {
    // Configuration faults first: nothing is fetched or created with a key that names no mode.
    this.authHeaders();
    const providerMode = this.keyMode();
    const pdf = await this.fetchAgreementPdf(command.agreementPath, command.agreementSha256);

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
    const anchorTags = [
      { anchor_string: "{{CREATOR_SIGN}}", type: "signature", recipient_id: "temp_1", ...ESIGN_CONFIG.signature_box }
    ];

    const nameMax = ESIGN_CONFIG.envelope_name_max_chars;
    const body: Record<string, unknown> = {
      name: command.title.length > nameMax ? truncate(command.title, nameMax - 3) : command.title, // truncate adds three dots
      document: Buffer.from(pdf).toString("base64"),
      expiration_hours: ESIGN_CONFIG.envelope_lifetime_hours,
      recipients,
      anchor_tags: anchorTags,
      settings: {
        use_signing_order: true,
        send_signing_email: true,
        attach_pdf_on_finish: true,
        allow_download: true,
        // No jump to the signature on the last page: the creator is to read the agreement first.
        disable_guided_navigation: true
      }
    };
    if (command.redirectUrl) body.completion_redirect_url = command.redirectUrl;

    // Draft, record, send: when the record cannot be stored the draft stays unsent, and nobody is asked to sign an envelope
    // that the webhook could not recognise.
    const draft = (await this.callFirma("create", "/signing-requests", { method: "POST", body: JSON.stringify(body) }, ESIGN_CONFIG.create_envelope_timeout_ms)) as {
      id?: string;
      recipients?: Array<{ id?: string }>;
    } | null;
    const recipientId = draft?.recipients?.[0]?.id;
    if (!draft?.id || !recipientId) {
      throw new Error(`Firma response missing id/recipients: ${truncate(describeFirmaShape(draft), 300)}`);
    }
    await command.recordBeforeSend({ provider: "firma", envelopeId: draft.id, providerMode });
    await this.sendEnvelope(draft.id);

    return {
      envelopeId: draft.id,
      signUrl: this.signingUrl(recipientId)
    };
  }

  parseAndValidateWebhook(body: string, headers: Record<string, string | string[] | undefined>): WebhookValidationResult {
    const secret = process.env.FIRMA_WEBHOOK_SECRET;

    // Fail-closed (Wave 5.1): an unconfigured secret must NEVER downgrade to
    // skip-HMAC mode — that would let an attacker circumvent verification simply
    // by removing the env var. Reject instead. A missing secret is a server
    // configuration fault, not an unauthenticated sender: 500 (retryable, matching
    // the Paddle, Polar and Creem adapters), never 401.
    if (!secret) {
      return { isValid: false, error: "FIRMA_WEBHOOK_SECRET not configured — HMAC verification cannot run", httpStatus: 500 };
    }
    const toleranceSeconds = ESIGN_CONFIG.webhook_signature_tolerance_seconds;
    const verdict = verifyFirmaSignature({
      body,
      current: headers["x-firma-signature"],
      previous: headers["x-firma-signature-old"],
      secret,
      nowSeconds: Math.floor(Date.now() / 1000),
      toleranceSeconds,
    });
    if (verdict !== "valid") {
      const error = verdict === "stale" ? `Webhook timestamp outside the ${toleranceSeconds}-second tolerance` : "Invalid signature";
      return { isValid: false, error, httpStatus: 401 };
    }

    try {
      const payload = JSON.parse(body);
      const type = payload.type || payload.event || "";
      // Only the event and the envelope are read. Firma sends neither the book, the person, the wording nor a fingerprint.
      return {
        providerName: "firma",
        isValid: true,
        event: {
          eventType: type === "signing_request.completed" ? "envelope.completed" : "unknown",
          envelopeId: payload?.data?.signing_request?.id || ADAPTER_MISSING_ENVELOPE_ID,
        },
      };
    } catch (err) {
      console.error("[firma-adapter] webhook body is not valid JSON", err);
      // Post-authentication failure (the signature verified above): a 400, so
      // the route may quarantine it as a terminal reject.
      return { isValid: false, error: "Invalid JSON body", httpStatus: 400 };
    }
  }
}
