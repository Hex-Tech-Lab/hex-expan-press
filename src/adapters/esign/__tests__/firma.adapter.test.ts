// Fail-closed contract tests for the Firma adapter (Wave 5.1, qa-intel
// security rule: the HMAC gate here is authorization-relevant and needs a
// sibling regression test).
import { describe, it, expect, vi, beforeEach, afterEach, beforeAll, afterAll } from "vitest";
import http from "node:http";
import https from "node:https";
import tls from "node:tls";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { Agent as UndiciAgent } from "undici";
import { FirmaAdapter, assertDialIsSafe, pinnedDispatcherFactory, pinnedDownloadFetch, pinnedLookupFor, type PinnedDispatcherFactory, type Pin } from "../firma.adapter";
import { passthroughDownload } from "../../../../tests/helpers/esign-transport";
import type { DraftEnvelope } from "../../../domain/esign/esign.port";
import { firmaSignature } from "../../../../tests/helpers/firma-signature";
import { ESIGN_CONFIG } from "../../../config/esign";

const SECRET = "test-webhook-secret";

function signedBody(payload: unknown, secret = SECRET): { body: string; headers: Record<string, string> } {
  const body = JSON.stringify(payload);
  return { body, headers: { "x-firma-signature": firmaSignature(body, secret), "content-type": "application/json" } };
}

function completedPayload(metadata: Record<string, string>): unknown {
  return {
    type: "signing_request.completed",
    data: { signing_request: { id: "env_123", metadata } },
  };
}

describe("FirmaAdapter.parseAndValidateWebhook (fail-closed HMAC gate)", () => {
  beforeEach(() => {
    vi.stubEnv("FIRMA_WEBHOOK_SECRET", SECRET);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("FAILS CLOSED when FIRMA_WEBHOOK_SECRET is unconfigured — unsigned payload rejected", async () => {
    vi.stubEnv("FIRMA_WEBHOOK_SECRET", "");
    const adapter = new FirmaAdapter(async () => [{ address: "93.184.216.34" }], passthroughDownload);
    const result = await adapter.parseAndValidateWebhook(
      JSON.stringify(completedPayload({ productId: "p1", userId: "u1" })),
      { "content-type": "application/json" },
    );
    expect(result.isValid).toBe(false);
    expect(result.error).toContain("not configured");
    // A missing secret is a server configuration fault: 500 (Firma retries), never 401.
    expect(result.httpStatus).toBe(500);
  });

  it("FAILS CLOSED for a correctly SIGNED payload when the secret is unconfigured", async () => {
    // No skip-HMAC downgrade path exists: a valid signature cannot rescue a
    // request when the secret is missing — the endpoint rejects regardless.
    vi.stubEnv("FIRMA_WEBHOOK_SECRET", "");
    const adapter = new FirmaAdapter(async () => [{ address: "93.184.216.34" }], passthroughDownload);
    const { body, headers } = signedBody(completedPayload({ productId: "p1", userId: "u1" }), SECRET);
    const result = await adapter.parseAndValidateWebhook(body, headers);
    expect(result.isValid).toBe(false);
  });

  it("rejects a wrong-secret signature while the secret is configured", async () => {
    const adapter = new FirmaAdapter(async () => [{ address: "93.184.216.34" }], passthroughDownload);
    const { body, headers } = signedBody(completedPayload({ productId: "p1", userId: "u1" }), "attacker-secret");
    const result = await adapter.parseAndValidateWebhook(body, headers);
    expect(result.isValid).toBe(false);
    expect(result.error).toBe("Invalid signature");
    // A bad signature is an unauthenticated sender: 401, unchanged by the missing-secret fix.
    expect(result.httpStatus).toBe(401);
  });

  it("accepts a validly-signed completed envelope and maps the event", async () => {
    const adapter = new FirmaAdapter(async () => [{ address: "93.184.216.34" }], passthroughDownload);
    const { body, headers } = signedBody(completedPayload({ productId: "p1", userId: "u1" }));
    const result = await adapter.parseAndValidateWebhook(body, headers);
    expect(result.isValid).toBe(true);
    // Nothing but the event and the envelope is taken from the message, whatever else it holds.
    expect(result.event).toEqual({ eventType: "envelope.completed", envelopeId: "env_123" });
  });

  it("accepts a delivery whose old-secret header matches the configured secret (7 days after a rotation)", async () => {
    const adapter = new FirmaAdapter(async () => [{ address: "93.184.216.34" }], passthroughDownload);
    const { body, headers } = signedBody(completedPayload({ productId: "p1", userId: "u1" }), "rotated-secret");
    const result = await adapter.parseAndValidateWebhook(body, { ...headers, "x-firma-signature-old": firmaSignature(body, SECRET) });
    expect(result.isValid).toBe(true);
  });

  it("names a stale timestamp as such, with 401", async () => {
    const adapter = new FirmaAdapter(async () => [{ address: "93.184.216.34" }], passthroughDownload);
    const { body } = signedBody(completedPayload({ productId: "p1", userId: "u1" }));
    const limit = ESIGN_CONFIG.webhook_signature_tolerance_seconds;
    const old = firmaSignature(body, SECRET, Math.floor(Date.now() / 1000) - limit - 5);
    const result = await adapter.parseAndValidateWebhook(body, { "x-firma-signature": old });
    expect(result).toMatchObject({ isValid: false, httpStatus: 401, error: `Webhook timestamp outside the ${limit}-second tolerance` });
  });

  // Sharp-edges audit 2026-10-01: signature comparison is now constant-time
  // (timingSafeEqual over decoded hex bytes). Length-mismatched and non-hex
  // inputs must reject with the same "Invalid signature" result.
  it("rejects a MISSING signature header", async () => {
    const adapter = new FirmaAdapter(async () => [{ address: "93.184.216.34" }], passthroughDownload);
    const { body } = signedBody(completedPayload({ productId: "p1", userId: "u1" }));
    const result = await adapter.parseAndValidateWebhook(body, { "content-type": "application/json" });
    expect(result.isValid).toBe(false);
    expect(result.error).toBe("Invalid signature");
  });

  it("rejects a WRONG-LENGTH signature without throwing", async () => {
    const adapter = new FirmaAdapter(async () => [{ address: "93.184.216.34" }], passthroughDownload);
    const { body, headers } = signedBody(completedPayload({ productId: "p1", userId: "u1" }));
    headers["x-firma-signature"] = "abcd";
    const result = await adapter.parseAndValidateWebhook(body, headers);
    expect(result.isValid).toBe(false);
    expect(result.error).toBe("Invalid signature");
  });

  it("rejects a NON-HEX signature without throwing", async () => {
    const adapter = new FirmaAdapter(async () => [{ address: "93.184.216.34" }], passthroughDownload);
    const { body, headers } = signedBody(completedPayload({ productId: "p1", userId: "u1" }));
    headers["x-firma-signature"] = "z".repeat(64);
    const result = await adapter.parseAndValidateWebhook(body, headers);
    expect(result.isValid).toBe(false);
    expect(result.error).toBe("Invalid signature");
  });

  // Buffer.from(hex) truncates at junk / an unmatched final digit — a valid
  // signature with a suffix must still be rejected (CodeRabbit, PR #24).
  it.each([["z"], ["a"]])("rejects a VALID signature followed by %j", async (suffix) => {
    const adapter = new FirmaAdapter(async () => [{ address: "93.184.216.34" }], passthroughDownload);
    const { body, headers } = signedBody(completedPayload({ productId: "p1", userId: "u1" }));
    headers["x-firma-signature"] = String(headers["x-firma-signature"]) + suffix;
    const result = await adapter.parseAndValidateWebhook(body, headers);
    expect(result.isValid).toBe(false);
    expect(result.error).toBe("Invalid signature");
  });
});

// ---------------------------------------------------------------------------
// Sprint-10 F1: evidence port. The signed PDF must be retrievable and the
// consent-evidence object must upload + verify in Supabase Storage before any
// consent row is persisted. All fetches are stubbed — never hit the network.
// ---------------------------------------------------------------------------
const SUPABASE_URL = "https://unit.test.supabase.co";
const SUPABASE_KEY = "unit-test-key";
const EVIDENCE_BYTES = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31]); // "%PDF-1"

function jsonResponse(status: number, payload: unknown): Response {
  return new Response(JSON.stringify(payload), { status });
}

function bytesResponse(status: number, bytes: Uint8Array): Response {
  return new Response(bytes.slice().buffer as ArrayBuffer, { status });
}

describe("FirmaAdapter.fetchCompletedDocument (F1, LIVE-VERIFIED 2026-10-05)", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  // Live-verified contract (sprint 12): /documents and /documents/download are
  // 404 NOT_FOUND; the resource JSON carries document_url (a freshly-minted
  // signed Storage URL, ~1h TTL) and final_document_download_url (null on
  // unfinished requests — populated form UNVERIFIED, preferred when non-empty).
  const RESOURCE_URL = "https://api.firma.dev/functions/v1/signing-request-api/signing-requests/env_doc_1";
  const SIGNED_URL = "https://storage.firma.test/object/sign/consents/doc.pdf?token=jwt";
  const FINAL_URL = "https://storage.firma.test/object/sign/consents/final.pdf?token=jwt";

  function resourceResponse(overrides: Record<string, unknown> = {}): Response {
    return jsonResponse(200, {
      id: "env_doc_1",
      // Live-verified shape: status is an OBJECT, not a string.
      status: { sent: true, finished: true, cancelled: false, declined: false, expired: false },
      // Sprint-12-C: final_document_download_url is REQUIRED (document_url is
      // the unsigned source document and is never fetched anymore).
      final_document_download_url: FINAL_URL,
      document_url: SIGNED_URL,
      ...overrides,
    });
  }

  it("two-step flow: GET resource JSON → GET signed URL bytes, no Bearer forwarded to the signed URL", async () => {
    vi.stubEnv("FIRMA_API_KEY", "unit-firma-key");
    const fetchMock = vi.fn((input: unknown) =>
      String(input).includes("/signing-requests/")
        ? Promise.resolve(resourceResponse())
        : Promise.resolve(bytesResponse(200, EVIDENCE_BYTES)),
    );
    vi.stubGlobal("fetch", fetchMock);
    const adapter = new FirmaAdapter(async () => [{ address: "93.184.216.34" }], passthroughDownload);

    const bytes = await adapter.fetchCompletedDocument("env_doc_1");

    expect(bytes).toEqual(EVIDENCE_BYTES);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [resourceUrl, resourceInit] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(resourceUrl).toBe(RESOURCE_URL);
    expect(resourceInit.headers).toMatchObject({ Authorization: "Bearer unit-firma-key" });
    const [pdfUrl, pdfInit] = fetchMock.mock.calls[1] as unknown as [string, RequestInit];
    expect(pdfUrl).toBe(FINAL_URL);
    expect((pdfInit.headers as Record<string, string> | undefined)?.Authorization).toBeUndefined();
  });

  it("prefers final_document_download_url when the resource carries it", async () => {
    vi.stubEnv("FIRMA_API_KEY", "unit-firma-key");
    const fetchMock = vi.fn((input: unknown) =>
      String(input).includes("/signing-requests/")
        ? Promise.resolve(resourceResponse({ final_document_download_url: FINAL_URL }))
        : Promise.resolve(bytesResponse(200, EVIDENCE_BYTES)),
    );
    vi.stubGlobal("fetch", fetchMock);
    const adapter = new FirmaAdapter(async () => [{ address: "93.184.216.34" }], passthroughDownload);

    await expect(adapter.fetchCompletedDocument("env_doc_1")).resolves.toEqual(EVIDENCE_BYTES);
    const [pdfUrl] = fetchMock.mock.calls[1] as unknown as [string];
    expect(pdfUrl).toBe(FINAL_URL);
  });

  it("TERMINAL (sprint-12-C): no document_url fallback — a failing final URL never degrades to the unsigned source document", async () => {
    vi.stubEnv("FIRMA_API_KEY", "unit-firma-key");
    const fetchMock = vi.fn((input: unknown) => {
      if (String(input).includes("/signing-requests/")) return Promise.resolve(resourceResponse({ final_document_download_url: FINAL_URL }));
      if (String(input) === FINAL_URL) return Promise.resolve(jsonResponse(404, { error: "not ready" }));
      return Promise.resolve(bytesResponse(200, EVIDENCE_BYTES)); // document_url serves a VALID PDF — must never be fetched
    });
    vi.stubGlobal("fetch", fetchMock);
    const adapter = new FirmaAdapter(async () => [{ address: "93.184.216.34" }], passthroughDownload);

    await expect(adapter.fetchCompletedDocument("env_doc_1")).rejects.toThrow(/did not yield PDF bytes within the 20 MiB cap/);
    const fetchedUrls = fetchMock.mock.calls.map((c) => String(c[0]));
    expect(fetchedUrls).not.toContain(SIGNED_URL); // the unsigned source document was never requested
    expect(fetchMock).toHaveBeenCalledTimes(2); // resource GET + the one strict candidate
  });

  it("TERMINAL (sprint-12-C): null final_document_download_url rejects even though document_url serves valid PDF bytes", async () => {
    vi.stubEnv("FIRMA_API_KEY", "unit-firma-key");
    const fetchMock = vi.fn((input: unknown) => {
      if (String(input).includes("/signing-requests/")) return Promise.resolve(resourceResponse({ final_document_download_url: null }));
      return Promise.resolve(bytesResponse(200, EVIDENCE_BYTES));
    });
    vi.stubGlobal("fetch", fetchMock);
    const adapter = new FirmaAdapter(async () => [{ address: "93.184.216.34" }], passthroughDownload);

    await expect(adapter.fetchCompletedDocument("env_doc_1")).rejects.toThrow(/no final_document_download_url/);
    expect(fetchMock).toHaveBeenCalledTimes(1); // no download fetch at all
  });

  it("throws on a non-200 resource response (route 500s → Firma retries, nothing persisted)", async () => {
    vi.stubEnv("FIRMA_API_KEY", "unit-firma-key");
    vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(jsonResponse(503, { error: "unavailable" }))));
    const adapter = new FirmaAdapter(async () => [{ address: "93.184.216.34" }], passthroughDownload);

    await expect(adapter.fetchCompletedDocument("env_doc_2")).rejects.toThrow(/completed-document resource fetch failed \(503\)/);
  });

  it("TERMINAL (sprint-12-C): non-string final_document_download_url rejects", async () => {
    vi.stubEnv("FIRMA_API_KEY", "unit-firma-key");
    vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(resourceResponse({ document_url: null, final_document_download_url: 42 }))));
    const adapter = new FirmaAdapter(async () => [{ address: "93.184.216.34" }], passthroughDownload);

    await expect(adapter.fetchCompletedDocument("env_doc_3")).rejects.toThrow(/no final_document_download_url/);
  });

  it("throws when no candidate URL yields PDF bytes (200 with EMPTY or non-PDF bytes must never become evidence)", async () => {
    vi.stubEnv("FIRMA_API_KEY", "unit-firma-key");
    vi.stubGlobal("fetch", vi.fn((input: unknown) =>
      String(input).includes("/signing-requests/")
        ? Promise.resolve(resourceResponse())
        : Promise.resolve(bytesResponse(200, new TextEncoder().encode('{"error":"not found"}'))),
    ));
    const adapter = new FirmaAdapter(async () => [{ address: "93.184.216.34" }], passthroughDownload);

    await expect(adapter.fetchCompletedDocument("env_doc_4")).rejects.toThrow(/did not yield PDF bytes within the 20 MiB cap/);
  });

  // ---- Sprint-12-B: state finality (draft-acceptance vulnerability) ----

  it("TERMINAL: refuses a non-finished envelope (draft) — no download fetch at all", async () => {
    vi.stubEnv("FIRMA_API_KEY", "unit-firma-key");
    const fetchMock = vi.fn((input: unknown) =>
      String(input).includes("/signing-requests/")
        ? Promise.resolve(resourceResponse({ status: { sent: true, finished: false, cancelled: false, declined: false, expired: false } }))
        : Promise.resolve(bytesResponse(200, EVIDENCE_BYTES)),
    );
    vi.stubGlobal("fetch", fetchMock);
    const adapter = new FirmaAdapter(async () => [{ address: "93.184.216.34" }], passthroughDownload);

    await expect(adapter.fetchCompletedDocument("env_draft")).rejects.toThrow(/not a FINISHED signature request.*finished.:false/);
    expect(fetchMock).toHaveBeenCalledTimes(1); // resource GET only — never the signed URL
  });

  it("TERMINAL: refuses a cancelled envelope (even with document_url present)", async () => {
    vi.stubEnv("FIRMA_API_KEY", "unit-firma-key");
    vi.stubGlobal("fetch", vi.fn((input: unknown) =>
      String(input).includes("/signing-requests/")
        ? Promise.resolve(resourceResponse({ status: { sent: true, finished: false, cancelled: true, declined: false, expired: false } }))
        : Promise.resolve(bytesResponse(200, EVIDENCE_BYTES)),
    ));
    const adapter = new FirmaAdapter(async () => [{ address: "93.184.216.34" }], passthroughDownload);

    await expect(adapter.fetchCompletedDocument("env_cancelled")).rejects.toThrow(/not a FINISHED signature request/);
  });

  it("TERMINAL: refuses when is_partial===true (honored defensively per directive)", async () => {
    vi.stubEnv("FIRMA_API_KEY", "unit-firma-key");
    vi.stubGlobal("fetch", vi.fn((input: unknown) =>
      String(input).includes("/signing-requests/")
        ? Promise.resolve(resourceResponse({ is_partial: true }))
        : Promise.resolve(bytesResponse(200, EVIDENCE_BYTES)),
    ));
    const adapter = new FirmaAdapter(async () => [{ address: "93.184.216.34" }], passthroughDownload);

    await expect(adapter.fetchCompletedDocument("env_partial")).rejects.toThrow(/is_partial=true/);
  });

  // ---- Sprint-12-B: SSRF surface + credential hygiene ----

  it.each([
    ["http://storage.firma.test/object/sign/a.pdf?token=t", "plain http"],
    ["https://localhost/object/sign/a.pdf", "localhost"],
    ["https://169.254.169.254/latest/meta-data", "cloud metadata endpoint"],
    ["https://10.0.0.5/object/sign/a.pdf", "private 10.x"],
    ["https://[::1]/object/sign/a.pdf", "IPv6 loopback (bracketed literal)"],
    ["https://[::ffff:127.0.0.1]/object/sign/a.pdf", "IPv4-mapped loopback"],
    ["https://[::ffff:169.254.169.254]/latest/meta-data", "IPv4-mapped metadata endpoint"],
    ["https://[::ffff:8.8.8.8]/object/sign/a.pdf", "IPv4-mapped public (whole class rejected)"],
    ["https://[fe80::1]/object/sign/a.pdf", "IPv6 link-local"],
    ["https://[fd00::1]/object/sign/a.pdf", "IPv6 unique-local (fc00::/7)"],
    ["https://[::]/object/sign/a.pdf", "unspecified address"],
  ])("rejects unsafe download URL (%s — %s)", async (badUrl) => {
    vi.stubEnv("FIRMA_API_KEY", "unit-firma-key");
    vi.stubGlobal("fetch", vi.fn((input: unknown) =>
      String(input).includes("/signing-requests/")
        ? Promise.resolve(resourceResponse({ final_document_download_url: badUrl }))
        : Promise.resolve(bytesResponse(200, EVIDENCE_BYTES)),
    ));
    const adapter = new FirmaAdapter(async () => [{ address: "93.184.216.34" }], passthroughDownload);

    await expect(adapter.fetchCompletedDocument("env_ssrf")).rejects.toThrow(/failed the HTTPS\/SSRF validation/);
  });

  it("sends NO credentials to the signed URL: headers empty, credentials omitted", async () => {
    vi.stubEnv("FIRMA_API_KEY", "unit-firma-key");
    let signedUrlInit: RequestInit | undefined;
    const fetchMock = vi.fn((input: unknown, init?: RequestInit) => {
      if (!String(input).includes("/signing-requests/")) signedUrlInit = init;
      return String(input).includes("/signing-requests/")
        ? Promise.resolve(resourceResponse())
        : Promise.resolve(bytesResponse(200, EVIDENCE_BYTES));
    });
    vi.stubGlobal("fetch", fetchMock);
    const adapter = new FirmaAdapter(async () => [{ address: "93.184.216.34" }], passthroughDownload);

    await adapter.fetchCompletedDocument("env_doc_1");

    const headers = ((signedUrlInit?.headers ?? {}) as Record<string, unknown>);
    expect(headers["Authorization"]).toBeUndefined();
    expect(headers["apikey"]).toBeUndefined();
    expect(Object.keys(headers)).toHaveLength(0);
    expect(signedUrlInit?.credentials).toBe("omit");
  });

  it("loop containment: a network rejection during download is caught INSIDE the loop (aggregate error, not the raw throw)", async () => {
    vi.stubEnv("FIRMA_API_KEY", "unit-firma-key");
    const fetchMock = vi.fn((input: unknown) => {
      if (String(input).includes("/signing-requests/")) return Promise.resolve(resourceResponse());
      return Promise.reject(new TypeError("fetch failed: DNS timeout")); // network-level rejection
    });
    vi.stubGlobal("fetch", fetchMock);
    const adapter = new FirmaAdapter(async () => [{ address: "93.184.216.34" }], passthroughDownload);

    // The raw TypeError must NOT escape — the loop catches, logs, and the
    // aggregate terminal error is thrown instead.
    await expect(adapter.fetchCompletedDocument("env_neterr")).rejects.toThrow(/did not yield PDF bytes within the 20 MiB cap/);
    await expect(adapter.fetchCompletedDocument("env_neterr2").catch((e: unknown) => Promise.reject((e as Error).message.includes("DNS timeout") ? new Error("RAW-ESCAPED") : e))).rejects.toThrow(/did not yield PDF bytes/);
  });

  it("a redirecting signed URL is NOT followed (redirect: manual — founder-applied hardening)", async () => {
    vi.stubEnv("FIRMA_API_KEY", "unit-firma-key");
    const redirectTarget = "https://internal.service/steal";
    const fetchMock = vi.fn((input: unknown) => {
      if (String(input).includes("/signing-requests/")) return Promise.resolve(resourceResponse());
      // 302 → with redirect:"manual" the response is returned UNFOLLOWED;
      // res.ok is false → the candidate is rejected, nothing is fetched at the target.
      return Promise.resolve(new Response(null, { status: 302, headers: { location: redirectTarget } }));
    });
    vi.stubGlobal("fetch", fetchMock);
    const adapter = new FirmaAdapter(async () => [{ address: "93.184.216.34" }], passthroughDownload);

    await expect(adapter.fetchCompletedDocument("env_redirect")).rejects.toThrow(/did not yield PDF bytes within the 20 MiB cap/);
    const fetchedUrls = fetchMock.mock.calls.map((c) => String(c[0]));
    expect(fetchedUrls).not.toContain(redirectTarget); // the redirect was never followed
  });

  // ---- Sprint-12 closure: DNS-level SSRF defense (Cubic P2 on PR #82) ----

  it("rejects a benign hostname that RESOLVES into a private range (DNS rebinding/metadata)", async () => {
    vi.stubEnv("FIRMA_API_KEY", "unit-firma-key");
    // The provider-controlled name resolves at 169.254.169.254 — must be rejected BEFORE any byte fetch.
    const adapter = new FirmaAdapter(async () => [{ address: "169.254.169.254" }], passthroughDownload);
    const fetchMock = vi.fn((input: unknown) => {
      if (String(input).includes("/signing-requests/")) return Promise.resolve(resourceResponse());
      return Promise.resolve(bytesResponse(200, EVIDENCE_BYTES));
    });
    vi.stubGlobal("fetch", fetchMock);

    await expect(adapter.fetchCompletedDocument("env_dns")).rejects.toThrow(/did not yield PDF bytes within the 20 MiB cap/);
    expect(fetchMock).toHaveBeenCalledTimes(1); // resource GET only — the signed URL was never fetched
  });

  it("fails CLOSED when host resolution throws (no fetch without a verified address)", async () => {
    vi.stubEnv("FIRMA_API_KEY", "unit-firma-key");
    const fetchMock = vi.fn((input: unknown) => {
      if (String(input).includes("/signing-requests/")) return Promise.resolve(resourceResponse());
      return Promise.resolve(bytesResponse(200, EVIDENCE_BYTES));
    });
    vi.stubGlobal("fetch", fetchMock);
    const adapter = new FirmaAdapter(async () => { throw new Error("ENOTFOUND (simulated resolver outage)"); }, passthroughDownload);

    await expect(adapter.fetchCompletedDocument("env_dnsfail")).rejects.toThrow(/did not yield PDF bytes within the 20 MiB cap/);
    expect(fetchMock).toHaveBeenCalledTimes(1); // resource GET only — the signed URL was never fetched
  });

  it("accepts when every resolved address is public (multi-A record)", async () => {
    vi.stubEnv("FIRMA_API_KEY", "unit-firma-key");
    const fetchMock = vi.fn((input: unknown) => {
      if (String(input).includes("/signing-requests/")) return Promise.resolve(resourceResponse());
      return Promise.resolve(bytesResponse(200, EVIDENCE_BYTES));
    });
    vi.stubGlobal("fetch", fetchMock);
    const adapter = new FirmaAdapter(async () => [{ address: "93.184.216.34" }, { address: "2606:2800:220:1:248:1893:25c8:1946" }], passthroughDownload);

    await expect(adapter.fetchCompletedDocument("env_multi")).resolves.toEqual(EVIDENCE_BYTES);
  });

  // ---- Sprint-12-B: memory exhaustion cap ----

  it("rejects when content-length exceeds the 20 MiB cap (cancelled before buffering)", async () => {
    vi.stubEnv("FIRMA_API_KEY", "unit-firma-key");
    const cancel = vi.fn(async () => {});
    const oversized = new Response(null, { headers: { "content-length": String(21 * 1024 * 1024) } });
    Object.defineProperty(oversized, "body", { value: { cancel } });
    vi.stubGlobal("fetch", vi.fn((input: unknown) =>
      String(input).includes("/signing-requests/")
        ? Promise.resolve(resourceResponse())
        : Promise.resolve(oversized),
    ));
    const adapter = new FirmaAdapter(async () => [{ address: "93.184.216.34" }], passthroughDownload);

    await expect(adapter.fetchCompletedDocument("env_big")).rejects.toThrow(/20 MiB cap/);
    expect(cancel).toHaveBeenCalled();
  });

  it("aborts mid-stream when streamed chunks exceed the 20 MiB cap (reader.cancel called)", async () => {
    vi.stubEnv("FIRMA_API_KEY", "unit-firma-key");
    const cancel = vi.fn(async () => {});
    const bigChunk = new Uint8Array(11 * 1024 * 1024); // two chunks → 22 MiB > cap
    let reads = 0;
    const fakeRes = {
      ok: true,
      status: 200,
      headers: new Headers(),
      body: {
        getReader: () => ({
          read: async () => (reads++ < 2 ? { done: false, value: bigChunk } : { done: true, value: undefined }),
          cancel,
        }),
      },
    };
    vi.stubGlobal("fetch", vi.fn((input: unknown) =>
      String(input).includes("/signing-requests/")
        ? Promise.resolve(resourceResponse())
        : Promise.resolve(fakeRes),
    ));
    const adapter = new FirmaAdapter(async () => [{ address: "93.184.216.34" }], passthroughDownload);

    await expect(adapter.fetchCompletedDocument("env_stream")).rejects.toThrow(/20 MiB cap/);
    expect(cancel).toHaveBeenCalled(); // the stall/overflow was cut off immediately
  });

  it("streams a large-but-legal payload (just under the cap) end to end", async () => {
    vi.stubEnv("FIRMA_API_KEY", "unit-firma-key");
    const chunk = new Uint8Array(10 * 1024 * 1024); // 2 × 10 MiB = 20 MiB exactly (not > cap)
    chunk[0] = 0x25; chunk[1] = 0x50; chunk[2] = 0x44; chunk[3] = 0x46; chunk[4] = 0x2d; // "%PDF-"
    let reads = 0;
    const fakeRes = {
      ok: true,
      status: 200,
      headers: new Headers(),
      body: {
        getReader: () => ({
          read: async () => (reads++ < 2 ? { done: false, value: chunk } : { done: true, value: undefined }),
          cancel: vi.fn(async () => {}),
        }),
      },
    };
    vi.stubGlobal("fetch", vi.fn((input: unknown) =>
      String(input).includes("/signing-requests/")
        ? Promise.resolve(resourceResponse())
        : Promise.resolve(fakeRes),
    ));
    const adapter = new FirmaAdapter(async () => [{ address: "93.184.216.34" }], passthroughDownload);

    const bytes = await adapter.fetchCompletedDocument("env_edge");
    expect(bytes.byteLength).toBe(20 * 1024 * 1024);
    expect(Buffer.from(bytes.slice(0, 5)).toString("latin1")).toBe("%PDF-"); // header preserved through the stream
  });
});

// ---------------------------------------------------------------------------
// Sprint 13 (P0): DNS-pinned dispatcher — TOCTOU eradication. The sprint-12
// DNS-level defense validated resolved addresses BEFORE the fetch, but the
// fetch then resolved the hostname a SECOND time on its own — a 0-TTL DNS
// rebinding in that millisecond window could rebind the dial target onto an
// internal/metadata IP. The pinned dispatcher closes the window
// structurally: the transport NEVER consults DNS; it dials exactly the
// validated address set. These tests run against REAL local sockets.
// ---------------------------------------------------------------------------
describe("Sprint-13: DNS-pinned dispatcher (TOCTOU eradication)", () => {
  // Hermetic TLS fixture: self-signed cert generated at runtime into tmpdir —
  // never committed, never leaves the machine. Shared by the SNI test and the
  // composition tests (the dial layer requires HTTPS; tests relax trust ONLY
  // for the local self-signed cert — production factories never do).
  let certDir = "";
  let keyPem = "";
  let certPem = "";
  beforeAll(() => {
    certDir = fs.mkdtempSync(path.join(os.tmpdir(), "firma-pin-"));
    const keyPath = path.join(certDir, "key.pem");
    const certPath = path.join(certDir, "cert.pem");
    execFileSync("openssl", [
      "req", "-x509", "-newkey", "rsa:2048", "-keyout", keyPath, "-out", certPath,
      "-days", "1", "-nodes", "-subj", "/CN=pin-e2e.invalid",
      "-addext", "subjectAltName=DNS:pin-e2e.invalid",
    ]);
    keyPem = fs.readFileSync(keyPath, "utf8");
    certPem = fs.readFileSync(certPath, "utf8");
  });
  afterAll(() => {
    if (certDir) fs.rmSync(certDir, { recursive: true, force: true });
  });

  /** Test-only dispatcher factory: production pinned lookup + relaxed trust
   *  for the self-signed local cert. Retained for transport-level TLS tests. */
  const relaxedTlsFactory = (pin: Pin): ReturnType<PinnedDispatcherFactory> =>
    new UndiciAgent({ connect: { rejectUnauthorized: false, lookup: pinnedLookupFor(pin) as never } }) as unknown as ReturnType<PinnedDispatcherFactory>;

  it("PRODUCTION transport dials the pinned address with the original Host header — no DNS lookup can occur (NXDOMAIN-proof host)", async () => {
    const seen: { host?: string; remote?: string }[] = [];
    const server = http.createServer((req, res) => {
      seen.push({ host: req.headers.host, remote: req.socket.remoteAddress });
      res.writeHead(200, { "content-type": "application/pdf", "content-length": String(EVIDENCE_BYTES.byteLength) });
      res.end(Buffer.from(EVIDENCE_BYTES));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    try {
      // `pin-e2e.invalid` is in the reserved .invalid TLD: REAL DNS would
      // answer NXDOMAIN. Success here therefore PROVES the dial went to the
      // pinned 127.0.0.1 without any resolution of the URL hostname.
      const pin: Pin = { host: "pin-e2e.invalid", addresses: ["127.0.0.1"] };
      const res = await pinnedDownloadFetch(
        `http://pin-e2e.invalid:${port}/final.pdf`,
        { redirect: "manual" },
        pinnedDispatcherFactory(pin),
      );
      expect(res.status).toBe(200);
      const body = new Uint8Array(await res.arrayBuffer());
      expect(Buffer.from(body.slice(0, 5)).toString("latin1")).toBe("%PDF-");
      expect(seen).toHaveLength(1);
      expect(seen[0].host).toBe(`pin-e2e.invalid:${port}`); // Host header keeps the hostname
      expect(seen[0].remote).toBe("127.0.0.1"); // the dial target is the PINNED address
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("TLS dial preserves the hostname as SNI while physically dialing the pinned IP", async () => {
    const seen: { host?: string; sni?: string; remote?: string }[] = [];
    const server = https.createServer({ key: keyPem, cert: certPem }, (req, res) => {
      const socket = req.socket as tls.TLSSocket;
      seen.push({ host: req.headers.host, sni: typeof socket.servername === "string" ? socket.servername : undefined, remote: socket.remoteAddress });
      res.writeHead(200, { "content-type": "application/pdf" });
      res.end(Buffer.from(EVIDENCE_BYTES));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    try {
      const pin: Pin = { host: "pin-e2e.invalid", addresses: ["127.0.0.1"] };
      // Test-only TLS relaxation: the PRODUCTION factory enforces cert
      // verification; this fixture only relaxes trust for the self-signed
      // local cert. The pin lookup itself IS production code.
      const res = await pinnedDownloadFetch(
        `https://pin-e2e.invalid:${port}/final.pdf`,
        { redirect: "manual" },
        relaxedTlsFactory(pin),
      );
      expect(res.status).toBe(200);
      expect(seen).toHaveLength(1);
      expect(seen[0].sni).toBe("pin-e2e.invalid"); // TLS SNI = original hostname
      expect(seen[0].host).toBe(`pin-e2e.invalid:${port}`); // Host header = original hostname
      expect(seen[0].remote).toBe("127.0.0.1"); // dial target = pinned IP
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("pinned lookup FAILS CLOSED for any hostname outside the validated pin", async () => {
    const lookup = pinnedLookupFor({ host: "storage.firma.test", addresses: ["93.184.216.34"] });
    const result = await new Promise<{ err: Error | null; addrs: unknown }>((resolve) => {
      lookup("evil.attacker.test", {}, (err, addrs) => resolve({ err, addrs }));
    });
    expect(result.err).toBeInstanceOf(Error);
    expect(result.err?.message).toContain("SSRF pin violation");
    expect(result.addrs).toBeUndefined();
  });

  it("adapter feeds the VALIDATED pin into the dispatcher factory (and never when the host is rejected)", async () => {
    vi.stubEnv("FIRMA_API_KEY", "unit-firma-key");
    const finishedResource = (): Response =>
      new Response(JSON.stringify({
        id: "env_pin",
        status: { sent: true, finished: true, cancelled: false, declined: false, expired: false },
        final_document_download_url: "https://storage.firma.test/object/sign/consents/final.pdf?token=jwt",
      }), { status: 200 });
    vi.stubGlobal("fetch", vi.fn((input: unknown) =>
      String(input).includes("/signing-requests/")
        ? Promise.resolve(finishedResource())
        : Promise.resolve(bytesResponse(200, EVIDENCE_BYTES)),
    ));
    const pins: Pin[] = [];
    const spyFactory: PinnedDispatcherFactory = (pin) => {
      pins.push(pin);
      return pinnedDispatcherFactory(pin);
    };
    const adapter = new FirmaAdapter(async () => [{ address: "93.184.216.34" }], passthroughDownload, spyFactory);
    await adapter.fetchCompletedDocument("env_pin_passed");
    expect(pins).toEqual([{ host: "storage.firma.test", addresses: ["93.184.216.34"] }]);

    // Negative: a host resolving into a forbidden range never reaches the
    // transport — the factory must NOT be invoked (no dispatcher, no dial).
    pins.length = 0;
    const rebindingAdapter = new FirmaAdapter(async () => [{ address: "169.254.169.254" }], passthroughDownload, spyFactory);
    vi.stubGlobal("fetch", vi.fn((input: unknown) =>
      String(input).includes("/signing-requests/")
        ? Promise.resolve(finishedResource())
        : Promise.resolve(bytesResponse(200, EVIDENCE_BYTES)),
    ));
    await expect(rebindingAdapter.fetchCompletedDocument("env_pin_blocked")).rejects.toThrow(/did not yield PDF bytes within the 20 MiB cap/);
    expect(pins).toEqual([]);
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("multi-A pin: EVERY validated address is dialable; the dispatcher answers with the full set", async () => {
    const lookup = pinnedLookupFor({ host: "storage.firma.test", addresses: ["93.184.216.34", "2606:2800:220:1:248:1893:25c8:1946"] });
    const v4 = await new Promise<{ err: Error | null; addrs?: { address: string; family: number }[] }>((resolve) =>
      lookup("storage.firma.test", {}, (err, addrs) => resolve({ err, addrs })));
    expect(v4.err).toBeNull();
    expect(v4.addrs).toEqual([
      { address: "93.184.216.34", family: 4 },
      { address: "2606:2800:220:1:248:1893:25c8:1946", family: 6 },
    ]);
  });

  // ---- Composition (Cubic P2 on PR #84): downloadCapped with the REAL
  // ---- pinned transport + REAL production factory — the denylist can never
  // ---- allow a loopback dial through fetchCompletedDocument (by design), so
  // ---- the composition seam is exercised directly.

  // ---- Last-gate dial validation (Cubic P2, PR #84 round 3): a malformed
  // ---- pin can never reach the transport. Pure gate = direct unit tests;
  // ---- no dial seam exists to abuse (downloadCapped is private again).

  it("DIAL-GATE: a malformed pin pointing at a forbidden range is refused", () => {
    const forbid = (h: string) => h === "169.254.169.254" || h === "127.0.0.1";
    expect(() => assertDialIsSafe("https://storage.firma.test/final.pdf", { host: "storage.firma.test", addresses: ["169.254.169.254"] }, forbid))
      .toThrow(/dial-layer validation failed: pin address is in a forbidden range/);
  });

  it("DIAL-GATE: non-HTTPS URLs are refused at the dial layer", () => {
    const forbid = (h: string) => false;
    expect(() => assertDialIsSafe("http://storage.firma.test/final.pdf", { host: "storage.firma.test", addresses: ["93.184.216.34"] }, forbid))
      .toThrow(/dial-layer validation failed: non-HTTPS download URL/);
  });

  it("DIAL-GATE: pin/URL host mismatch is refused", () => {
    const forbid = (h: string) => false;
    expect(() => assertDialIsSafe("https://storage.firma.test/final.pdf", { host: "other.invalid", addresses: ["93.184.216.34"] }, forbid))
      .toThrow(/dial-layer validation failed: pin host does not match the URL host/);
  });

  it("DIAL-GATE: denylisted URL host, empty address set, and unparseable URLs are refused", () => {
    const forbid = (h: string) => h === "169.254.169.254";
    expect(() => assertDialIsSafe("https://169.254.169.254/final.pdf", { host: "169.254.169.254", addresses: ["93.184.216.34"] }, forbid))
      .toThrow(/dial-layer validation failed: forbidden download host/);
    expect(() => assertDialIsSafe("https://storage.firma.test/final.pdf", { host: "storage.firma.test", addresses: [] }, forbid))
      .toThrow(/dial-layer validation failed: pin has no validated addresses/);
    expect(() => assertDialIsSafe("not a url", { host: "x", addresses: ["93.184.216.34"] }, forbid))
      .toThrow(/dial-layer validation failed: [Ii]nvalid URL/);
  });

  it("DIAL-GATE: a fully valid URL+pin pair passes (the happy path is not over-blocked)", () => {
    const forbid = (h: string) => h.startsWith("10.") || h.startsWith("127.");
    expect(() => assertDialIsSafe("https://storage.firma.test/final.pdf?token=t", { host: "storage.firma.test", addresses: ["93.184.216.34", "2606:2800:220:1:248:1893:25c8:1946"] }, forbid))
      .not.toThrow();
  });
});

describe("FirmaAdapter.uploadConsentEvidence (F1 upload + read-back verify)", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it.each(["POST", "GET"])("a store that does not answer the %s ends at the time limit, and no consent can follow", async (silent) => {
    vi.stubEnv("SUPABASE_URL", SUPABASE_URL);
    vi.stubEnv("SUPABASE_SECRET_KEY", SUPABASE_KEY);
    const limit = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(limit.signal);
    vi.stubGlobal("fetch", (_url: string, init: RequestInit) =>
      (init.method ?? "GET") === silent
        ? new Promise((_resolve, reject) => {
            init.signal!.addEventListener("abort", () => reject(init.signal!.reason));
            queueMicrotask(() => limit.abort(new Error("time limit")));
          })
        : Promise.resolve(jsonResponse(200, {})));
    const adapter = new FirmaAdapter(async () => [{ address: "93.184.216.34" }], passthroughDownload);
    await expect(adapter.uploadConsentEvidence("user_9/env_f125.pdf", EVIDENCE_BYTES)).rejects.toThrow("time limit");
    expect(timeout).toHaveBeenCalledWith(ESIGN_CONFIG.storage_fetch_timeout_ms);
    timeout.mockRestore();
  });

  it("POSTs the raw PDF bytes with service-role headers and verifies with a read-back GET", async () => {
    vi.stubEnv("SUPABASE_URL", SUPABASE_URL);
    vi.stubEnv("SUPABASE_SECRET_KEY", SUPABASE_KEY);
    const fetchMock = vi.fn((input: unknown, init?: { method?: string }) =>
      init?.method === "POST"
        ? Promise.resolve(jsonResponse(200, {}))
        : Promise.resolve(bytesResponse(200, EVIDENCE_BYTES)),
    );
    vi.stubGlobal("fetch", fetchMock);
    const adapter = new FirmaAdapter(async () => [{ address: "93.184.216.34" }], passthroughDownload);

    await expect(adapter.uploadConsentEvidence("user_9/env_f125.pdf", EVIDENCE_BYTES)).resolves.toEqual(EVIDENCE_BYTES);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [postUrl, postInit] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(postUrl).toBe(`${SUPABASE_URL}/storage/v1/object/consents/user_9/env_f125.pdf`);
    expect(postInit.method).toBe("POST");
    expect(postInit.headers).toMatchObject({
      apikey: SUPABASE_KEY,
      Authorization: `Bearer ${SUPABASE_KEY}`,
      "Content-Type": "application/pdf",
    });
    expect(postInit.headers).not.toHaveProperty("x-upsert");
    const uploadedBytes = new Uint8Array(postInit.body as Uint8Array);
    expect(uploadedBytes).toEqual(EVIDENCE_BYTES);
    const [verifyUrl] = fetchMock.mock.calls[1] as unknown as [string];
    expect(verifyUrl).toBe(`${SUPABASE_URL}/storage/v1/object/consents/user_9/env_f125.pdf`);
  });

  it("throws on a failed upload and never runs the verification GET", async () => {
    vi.stubEnv("SUPABASE_URL", SUPABASE_URL);
    vi.stubEnv("SUPABASE_SECRET_KEY", SUPABASE_KEY);
    const fetchMock = vi.fn(() => Promise.resolve(jsonResponse(500, { error: "storage down" })));
    vi.stubGlobal("fetch", fetchMock);
    const adapter = new FirmaAdapter(async () => [{ address: "93.184.216.34" }], passthroughDownload);

    await expect(adapter.uploadConsentEvidence("user_9/env_f125.pdf", EVIDENCE_BYTES)).rejects.toThrow(
      /Consent evidence upload failed \(500\)/,
    );
    expect(fetchMock).toHaveBeenCalledTimes(1); // the upload only
  });

  it("throws when the read-back verification GET is not 200", async () => {
    vi.stubEnv("SUPABASE_URL", SUPABASE_URL);
    vi.stubEnv("SUPABASE_SECRET_KEY", SUPABASE_KEY);
    const fetchMock = vi.fn((input: unknown, init?: { method?: string }) =>
      init?.method === "POST"
        ? Promise.resolve(jsonResponse(200, {}))
        : Promise.resolve(jsonResponse(404, { error: "not found" })),
    );
    vi.stubGlobal("fetch", fetchMock);
    const adapter = new FirmaAdapter(async () => [{ address: "93.184.216.34" }], passthroughDownload);

    await expect(adapter.uploadConsentEvidence("user_9/env_f125.pdf", EVIDENCE_BYTES)).rejects.toThrow(
      /Consent evidence verification failed \(404\)/,
    );
  });

  it("throws when the verification GET reads bytes that do not match the upload (empty included)", async () => {
    vi.stubEnv("SUPABASE_URL", SUPABASE_URL);
    vi.stubEnv("SUPABASE_SECRET_KEY", SUPABASE_KEY);
    const fetchMock = vi.fn((input: unknown, init?: { method?: string }) =>
      init?.method === "POST"
        ? Promise.resolve(jsonResponse(200, {}))
        : Promise.resolve(bytesResponse(200, new Uint8Array(0))),
    );
    vi.stubGlobal("fetch", fetchMock);
    const adapter = new FirmaAdapter(async () => [{ address: "93.184.216.34" }], passthroughDownload);

    await expect(adapter.uploadConsentEvidence("user_9/env_f125.pdf", EVIDENCE_BYTES)).rejects.toThrow(
      /verification mismatch/,
    );
  });

  it("fails loud when Supabase env is unconfigured (no silent skip)", async () => {
    vi.stubEnv("SUPABASE_URL", "");
    vi.stubEnv("SUPABASE_SECRET_KEY", "");
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const adapter = new FirmaAdapter(async () => [{ address: "93.184.216.34" }], passthroughDownload);

    await expect(adapter.uploadConsentEvidence("user_9/env_f125.pdf", EVIDENCE_BYTES)).rejects.toThrow(
      /SUPABASE_URL\/SUPABASE_SECRET_KEY are not configured/,
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  describe("when the path already holds a file", () => {
    const FIRST = new TextEncoder().encode("%PDF-1.7 first version");
    const TAKEN = { statusCode: "409", error: "Duplicate", message: "The resource already exists" };
    const upload = (refusal: Response, stored: Uint8Array) => {
      vi.stubEnv("SUPABASE_URL", SUPABASE_URL);
      vi.stubEnv("SUPABASE_SECRET_KEY", SUPABASE_KEY);
      vi.spyOn(console, "warn").mockImplementation(() => {});
      vi.stubGlobal("fetch", vi.fn(async (_url: unknown, init?: { method?: string }) => (init?.method === "POST" ? refusal : bytesResponse(200, stored))));
      return new FirmaAdapter(async () => [{ address: "93.184.216.34" }], passthroughDownload).uploadConsentEvidence("user_9/env_f125.pdf", EVIDENCE_BYTES);
    };
    it.each([["400 with statusCode 409", 400, TAKEN], ["a plain 409", 409, {}]])("keeps the first file and returns it (%s)", async (_name, status, body) => {
      await expect(upload(jsonResponse(status, body), FIRST)).resolves.toEqual(FIRST);
      await expect(upload(jsonResponse(status, body), EVIDENCE_BYTES)).resolves.toEqual(EVIDENCE_BYTES);
    });
    it("refuses a stored file that is not a PDF", async () => {
      await expect(upload(jsonResponse(400, TAKEN), new Uint8Array(0))).rejects.toThrow(/verification mismatch/);
    });
    it.each([["another refusal", jsonResponse(400, { statusCode: "415" })], ["an unreadable refusal", new Response("<html>", { status: 400 })]])("does not take %s for a stored file", async (_name, refusal) => {
      await expect(upload(refusal, FIRST)).rejects.toThrow(/upload failed \(400\)/);
    });
  });
});

// The Firma create-and-send call is the provider's own request. Its transport failure carries status 503 (an outage for the
// router). A failure in the agreement PDF fetch from storage is not the provider and carries no status.
describe("FirmaAdapter.createEnvelope: which failures are provider outages", () => {
  const command = {
    agreementPath: "agreements/ann.pdf", agreementSha256: "039058c6f2c0cb492c533b0a4d14ef77cc0f78abccced5287d84a1a2011cfb81",
    signers: [{ name: "Ann Lee", email: "ann@example.com" }],
    title: "Agreement for Ann Lee",
    redirectUrl: "https://example.com/done",
    recordBeforeSend: async () => undefined,
  };

  afterEach(() => {
    vi.unstubAllGlobals();
    delete process.env.FIRMA_API_KEY;
  });

  it("sends the return address under the name Firma documents, completion_redirect_url", async () => {
    process.env.FIRMA_API_KEY = "firma_test_key";
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => jsonResponse(201, { id: "env_1", recipients: [{ id: "rec_1" }] }));
    vi.stubGlobal("fetch", fetchMock);
    const adapter = new FirmaAdapter(async () => [{ address: "93.184.216.34" }], passthroughDownload);
    vi.spyOn(adapter as unknown as { fetchAgreementPdf: (p: string) => Promise<Uint8Array> }, "fetchAgreementPdf").mockResolvedValue(new Uint8Array([1]));
    await adapter.createEnvelope(command);
    const sent = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body)) as Record<string, unknown>;
    expect(sent.completion_redirect_url).toBe("https://example.com/done");
    expect(sent).not.toHaveProperty("redirect_url");
    // The box fits the creator's column, and the page does not jump to it before the agreement is read.
    expect(sent.anchor_tags).toEqual([{ anchor_string: "{{CREATOR_SIGN}}", type: "signature", recipient_id: "temp_1", width: 16, height: 5 }]);
    expect(sent.settings).toEqual({ use_signing_order: true, send_signing_email: true, attach_pdf_on_finish: true, allow_download: true, disable_guided_navigation: true });
  });

  it.each([
    ["Ann Lee", "Ann", "Lee"],
    ["  Mary  Ann O'Neil ", "Mary Ann", "O'Neil"],
  ])("sends the name %j as first and last name", async (name, first_name, last_name) => {
    process.env.FIRMA_API_KEY = "firma_test_key";
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => jsonResponse(201, { id: "env_1", recipients: [{ id: "rec_1" }] }));
    vi.stubGlobal("fetch", fetchMock);
    const adapter = new FirmaAdapter(async () => [{ address: "93.184.216.34" }], passthroughDownload);
    vi.spyOn(adapter as unknown as { fetchAgreementPdf: (p: string) => Promise<Uint8Array> }, "fetchAgreementPdf").mockResolvedValue(new Uint8Array([1]));
    await adapter.createEnvelope({ ...command, signers: [{ name, email: "ann@example.com" }] });
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body)).recipients).toEqual([expect.objectContaining({ first_name, last_name })]);
  });

  it.each(["", "Ann", "Ann 123"])("sends nothing to Firma for the name %j, and it is no outage", async (name) => {
    process.env.FIRMA_API_KEY = "firma_test_key";
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const adapter = new FirmaAdapter(async () => [{ address: "93.184.216.34" }], passthroughDownload);
    vi.spyOn(adapter as unknown as { fetchAgreementPdf: (p: string) => Promise<Uint8Array> }, "fetchAgreementPdf").mockResolvedValue(new Uint8Array([1]));
    const err = await adapter.createEnvelope({ ...command, signers: [{ name, email: "ann@example.com" }] }).catch((e: unknown) => e) as Error & { status?: number };
    expect(err.message).toBe("a signer has no full legal name; nothing was sent to Firma");
    expect(err.status).toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("reports a transport failure of the Firma call as status 503 (a provider outage)", async () => {
    process.env.FIRMA_API_KEY = "firma_test_key";
    vi.stubGlobal("fetch", vi.fn(() => Promise.reject(new TypeError("fetch failed"))));
    const adapter = new FirmaAdapter(async () => [{ address: "93.184.216.34" }], passthroughDownload);
    vi.spyOn(adapter as unknown as { fetchAgreementPdf: (p: string) => Promise<Uint8Array> }, "fetchAgreementPdf").mockResolvedValue(new Uint8Array([1]));
    const err = await adapter.createEnvelope(command).catch((e: unknown) => e) as Error & { status?: number };
    expect(err.message).toContain("Firma create unreachable");
    expect(err.status).toBe(503);
  });

  it("reports a timed-out Firma call (AbortError or TimeoutError) as status 503", async () => {
    process.env.FIRMA_API_KEY = "firma_test_key";
    for (const name of ["AbortError", "TimeoutError"]) {
      const abort = new Error("the request timed out");
      abort.name = name;
      vi.stubGlobal("fetch", vi.fn(() => Promise.reject(abort)));
      const adapter = new FirmaAdapter(async () => [{ address: "93.184.216.34" }], passthroughDownload);
      vi.spyOn(adapter as unknown as { fetchAgreementPdf: (p: string) => Promise<Uint8Array> }, "fetchAgreementPdf").mockResolvedValue(new Uint8Array([1]));
      const err = await adapter.createEnvelope(command).catch((e: unknown) => e) as Error & { status?: number };
      expect(err.status).toBe(503);
      vi.unstubAllGlobals();
    }
  });

  it("rethrows a non-network error from the Firma call unchanged, with no status (a disallowed protocol is a configuration fault)", async () => {
    process.env.FIRMA_API_KEY = "firma_test_key";
    process.env.FIRMA_API_BASE = "http://insecure.example.com/api";
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    try {
      const adapter = new FirmaAdapter(async () => [{ address: "93.184.216.34" }], passthroughDownload);
      vi.spyOn(adapter as unknown as { fetchAgreementPdf: (p: string) => Promise<Uint8Array> }, "fetchAgreementPdf").mockResolvedValue(new Uint8Array([1]));
      const err = await adapter.createEnvelope(command).catch((e: unknown) => e) as Error & { status?: number };
      expect(err.message).toContain("Disallowed protocol");
      expect(err.status).toBeUndefined();
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      delete process.env.FIRMA_API_BASE;
    }
  });

  it("a malformed base URL is a configuration fault that throws before any request, with no status", async () => {
    process.env.FIRMA_API_KEY = "firma_test_key";
    process.env.FIRMA_API_BASE = "not a url";
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    try {
      const adapter = new FirmaAdapter(async () => [{ address: "93.184.216.34" }], passthroughDownload);
      vi.spyOn(adapter as unknown as { fetchAgreementPdf: (p: string) => Promise<Uint8Array> }, "fetchAgreementPdf").mockResolvedValue(new Uint8Array([1]));
      const err = await adapter.createEnvelope(command).catch((e: unknown) => e) as Error & { status?: number };
      expect(err).toBeInstanceOf(TypeError);
      expect(err.status).toBeUndefined();
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      delete process.env.FIRMA_API_BASE;
    }
  });

  it("does not give a storage failure a status: the router must not mark Firma down for it", async () => {
    process.env.FIRMA_API_KEY = "firma_test_key";
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const adapter = new FirmaAdapter(async () => [{ address: "93.184.216.34" }], passthroughDownload);
    vi.spyOn(adapter as unknown as { fetchAgreementPdf: (p: string) => Promise<Uint8Array> }, "fetchAgreementPdf").mockRejectedValue(new TypeError("storage fetch failed"));
    const err = await adapter.createEnvelope(command).catch((e: unknown) => e) as Error & { status?: number };
    expect(err.message).toBe("storage fetch failed");
    expect(err.status).toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

// The status a provider HTTP failure carries decides the outage, and the configuration and storage paths must never carry one.
describe("FirmaAdapter.createEnvelope: status decides the outage, configuration and storage never do", () => {
  const command = {
    agreementPath: "agreements/ann.pdf", agreementSha256: "039058c6f2c0cb492c533b0a4d14ef77cc0f78abccced5287d84a1a2011cfb81",
    signers: [{ name: "Ann Lee", email: "ann@example.com" }],
    title: "Agreement for Ann Lee",
    redirectUrl: "https://example.com/done",
    recordBeforeSend: async () => undefined,
  };
  const pdfBytes = new Uint8Array([1, 2, 3]);

  afterEach(() => {
    vi.unstubAllGlobals();
    delete process.env.FIRMA_API_KEY;
    delete process.env.SUPABASE_URL;
    delete process.env.SUPABASE_SECRET_KEY;
  });

  function adapterWithPdf() {
    const adapter = new FirmaAdapter(async () => [{ address: "93.184.216.34" }], passthroughDownload);
    vi.spyOn(adapter as unknown as { fetchAgreementPdf: (p: string) => Promise<Uint8Array> }, "fetchAgreementPdf").mockResolvedValue(pdfBytes);
    return adapter;
  }

  it.each([503, 401])("carries the HTTP status %i from the create call on the error (the router reads it)", async (status) => {
    process.env.FIRMA_API_KEY = "firma_test_key";
    vi.stubGlobal("fetch", vi.fn(async () => new Response("provider says no", { status })));
    const err = await adapterWithPdf().createEnvelope(command).catch((e: unknown) => e) as Error & { status?: number };
    expect(err.message).toContain(`Firma create failed (${status})`);
    expect(err.status).toBe(status);
  });

  it("keeps the signer's name and email out of a refused call's error, and names the code and the missing fields", async () => {
    process.env.FIRMA_API_KEY = "firma_test_key";
    const body = {
      error: "Ann Lee <ann@example.com> is missing required information",
      code: "VALIDATION_ERROR",
      phase: "send_validation",
      validation_errors: [{ recipient_index: 1, recipient_email: "ann@example.com", missing_fields: ["phone_number", "company"] }],
    };
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(body), { status: 400 })));
    const err = await adapterWithPdf().createEnvelope(command).catch((e: unknown) => e) as Error;
    expect(err.message).toBe("Firma create failed (400): VALIDATION_ERROR; phase send_validation; missing phone_number, company");
  });

  it.each([
    ["a refused call", 400, { validation_errors: [{ missing_fields: Array.from({ length: 5000 }, (_, i) => `field_${i}`) }] }],
    ["an answer without an id", 200, Object.fromEntries(Array.from({ length: 5000 }, (_, i) => [`field_${i}`, 1]))],
  ])("keeps the error of %s short, however large the answer is", async (_case, status, body) => {
    process.env.FIRMA_API_KEY = "firma_test_key";
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(body), { status })));
    const err = await adapterWithPdf().createEnvelope(command).catch((e: unknown) => e) as Error;
    expect(err.message).toContain("field_1");
    expect(err.message.length).toBeLessThan(600);
  });

  it("names only the shape of an answer without an id or a recipient", async () => {
    process.env.FIRMA_API_KEY = "firma_test_key";
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ name: "Ann Lee", recipients: [{ email: "ann@example.com" }] }))));
    const err = await adapterWithPdf().createEnvelope(command).catch((e: unknown) => e) as Error;
    expect(err.message).toBe("Firma response missing id/recipients: it has name, recipients");
  });

  it("keeps status 503 when reading the error body fails (the body is detail only)", async () => {
    process.env.FIRMA_API_KEY = "firma_test_key";
    const broken = { ok: false, status: 503, text: () => Promise.reject(new Error("body stream reset")) };
    vi.stubGlobal("fetch", vi.fn(async () => broken));
    const err = await adapterWithPdf().createEnvelope(command).catch((e: unknown) => e) as Error & { status?: number };
    expect(err.message).toContain("Firma create failed (503)");
    expect(err.status).toBe(503);
  });

  it("gives a missing FIRMA_API_KEY no status and sends no request (a configuration fault, not an outage)", async () => {
    vi.stubEnv("FIRMA_API_KEY", "");
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const err = await adapterWithPdf().createEnvelope(command).catch((e: unknown) => e) as Error & { status?: number };
    expect(err.message).toBe("FIRMA_API_KEY is not configured");
    expect(err.status).toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("gives a FIRMA_API_KEY with a control character no status and sends no request (invalid headers are a configuration fault)", async () => {
    vi.stubEnv("FIRMA_API_KEY", "key\r\nX-Injected: 1");
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const err = await adapterWithPdf().createEnvelope(command).catch((e: unknown) => e) as Error & { status?: number };
    expect(err.message).toBe("FIRMA_API_KEY contains a character that is not printable ASCII (configuration fault)");
    expect(err.message).not.toContain("X-Injected");
    expect(err.status).toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    ["a space", "key with-space"],
    ["a tab", "key\twith-tab"],
    ["a leading space", " keyvalue"],
    ["a trailing line feed (a pasted key)", "keyvalue\n"],
    ["a carriage return", "key\rvalue"],
    ["a DEL character", "key\x7fvalue"],
  ])("gives a FIRMA_API_KEY with %s no status and sends no request (the check is stricter than the header grammar on purpose)", async (_label, key) => {
    vi.stubEnv("FIRMA_API_KEY", key);
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const err = await adapterWithPdf().createEnvelope(command).catch((e: unknown) => e) as Error & { status?: number };
    expect(err.message).toBe("FIRMA_API_KEY contains a character that is not printable ASCII (configuration fault)");
    expect(err.status).toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("creates with a deadline signal from ESIGN_CONFIG, and a transport failure on it is a 503 outage", async () => {
    process.env.FIRMA_API_KEY = "firma_test_key";
    const fetchMock = vi.fn((_input: unknown, _init?: RequestInit) => Promise.reject(new TypeError("fetch failed")));
    vi.stubGlobal("fetch", fetchMock);
    const timeoutSpy = vi.spyOn(AbortSignal, "timeout");
    const adapter = new FirmaAdapter(async () => [{ address: "93.184.216.34" }], passthroughDownload);
    vi.spyOn(adapter as unknown as { fetchAgreementPdf: (p: string) => Promise<Uint8Array> }, "fetchAgreementPdf").mockResolvedValue(new Uint8Array([1]));
    const err = await adapter.createEnvelope(command).catch((e: unknown) => e) as Error & { status?: number };
    expect(err.status).toBe(503);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const init = fetchMock.mock.calls[0]?.[1] as RequestInit | undefined;
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    // The deadline is the settings value, not a literal: a mutant that drops or changes it fails here.
    expect(timeoutSpy).toHaveBeenCalledWith(ESIGN_CONFIG.create_envelope_timeout_ms);
    timeoutSpy.mockRestore();
    delete process.env.FIRMA_API_KEY;
  });

  it("gives a FIRMA_API_KEY with a non-ASCII character (a pasted curly quote) no status and sends no request", async () => {
    vi.stubEnv("FIRMA_API_KEY", "key\u201d");
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const err = await adapterWithPdf().createEnvelope(command).catch((e: unknown) => e) as Error & { status?: number };
    expect(err.message).toBe("FIRMA_API_KEY contains a character that is not printable ASCII (configuration fault)");
    expect(err.status).toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("does not wrap an undici UND_ERR_INVALID_ARG TypeError as an outage (a request the client refused to build)", async () => {
    process.env.FIRMA_API_KEY = "firma_test_key";
    const invalidArg = Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("invalid header"), { code: "UND_ERR_INVALID_ARG" }) });
    vi.stubGlobal("fetch", vi.fn(() => Promise.reject(invalidArg)));
    const err = await adapterWithPdf().createEnvelope(command).catch((e: unknown) => e) as Error & { status?: number };
    expect(err).toBe(invalidArg);
    expect(err.status).toBeUndefined();
  });

  it("sends the recorded PDF, and nothing when the storage holds another one", async () => {
    process.env.FIRMA_API_KEY = "firma_test_key";
    process.env.SUPABASE_URL = "https://db.example.test";
    process.env.SUPABASE_SECRET_KEY = "unit";
    const calls: string[] = [];
    let served = pdfBytes;
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: { body?: string }) => {
      if (url.includes("/storage/v1/object/")) return new Response(served);
      calls.push(url);
      expect(init?.body ? JSON.parse(init.body).document : "AQID").toBe("AQID"); // the three bytes, base64
      return new Response(JSON.stringify({ id: "env_1", recipients: [{ id: "rec_1" }] }));
    }));
    const adapter = new FirmaAdapter(async () => [{ address: "93.184.216.34" }], passthroughDownload);
    await expect(adapter.createEnvelope(command)).resolves.toMatchObject({ envelopeId: "env_1" });
    expect(calls.length).toBeGreaterThan(0);
    calls.length = 0;
    served = new Uint8Array([1, 2, 4]);
    await expect(adapter.createEnvelope(command)).rejects.toThrow(/Agreement PDF agreements\/ann\.pdf is not the recorded one/);
    expect(calls).toEqual([]);
  });

  it("gives a storage HTTP failure while fetching the agreement PDF no status (storage is not the provider)", async () => {
    process.env.FIRMA_API_KEY = "firma_test_key";
    process.env.SUPABASE_URL = "https://project.supabase.co";
    process.env.SUPABASE_SECRET_KEY = "storage_secret";
    const fetchMock = vi.fn(async (input: unknown) => {
      const url = String(input);
      if (url.includes("signing-requests")) throw new Error("Firma must not be reached");
      return new Response("storage down", { status: 500 });
    });
    vi.stubGlobal("fetch", fetchMock);
    const adapter = new FirmaAdapter(async () => [{ address: "93.184.216.34" }], passthroughDownload);
    const err = await adapter.createEnvelope(command).catch((e: unknown) => e) as Error & { status?: number };
    expect(err.message).toContain("Agreement PDF fetch failed (500)");
    expect(err.status).toBeUndefined();
    expect(fetchMock.mock.calls.some(([input]) => String(input).includes("signing-requests"))).toBe(false);
  });

  it("maps a TimeoutError during res.json() body read to a 503 outage, while keeping SyntaxError un-wrapped", async () => {
    process.env.FIRMA_API_KEY = "firma_test_key";
    const timeoutErr = Object.assign(new Error("body read timed out"), { name: "TimeoutError" });
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, status: 200, json: () => Promise.reject(timeoutErr) })));
    const err = await adapterWithPdf().createEnvelope(command).catch((e: unknown) => e) as Error & { status?: number };
    expect(err.status).toBe(503);
    expect(err.message).toContain("Firma create unreachable");

    const syntaxErr = new SyntaxError("Unexpected token");
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, status: 200, json: () => Promise.reject(syntaxErr) })));
    const rawErr = await adapterWithPdf().createEnvelope(command).catch((e: unknown) => e) as Error & { status?: number };
    expect(rawErr).toBe(syntaxErr);
    expect(rawErr.status).toBeUndefined();
  });
});

describe("FirmaAdapter.createEnvelope: draft, record, send", () => {
  const steps: string[] = [];
  const recordBeforeSend = vi.fn(async (_draft: DraftEnvelope) => {
    steps.push("record");
  });
  const command = { agreementPath: "agreements/ann.pdf", agreementSha256: "039058c6f2c0cb492c533b0a4d14ef77cc0f78abccced5287d84a1a2011cfb81", signers: [{ name: "Ann Lee", email: "ann@example.com" }], title: "Agreement for Ann Lee", redirectUrl: "", recordBeforeSend };
  const DRAFT = { id: "env_1", recipients: [{ id: "rec_1" }] };
  type Answer = () => Promise<Response> | Response;
  const answer = (status: number, body: unknown = {}): Answer => () => jsonResponse(status, body);
  const lost: Answer = () => Promise.reject(new TypeError("fetch failed"));
  const unreadable: Answer = () => new Response("<html>", { status: 200 });

  function create(send: Answer, check: Answer = answer(200, { status: { sent: false } }), title = command.title) {
    vi.stubGlobal("fetch", vi.fn(async (input: string, init?: RequestInit) => {
      const path = String(input).split("/signing-request-api")[1];
      const step = `${init?.method} ${path}`;
      steps.push(step);
      if (step === "POST /signing-requests") return jsonResponse(201, DRAFT);
      if (step === "POST /signing-requests/env_1/send") return send();
      if (step === "GET /signing-requests/env_1") return check();
      throw new Error(`unexpected call ${step}`);
    }));
    const adapter = new FirmaAdapter(async () => [{ address: "93.184.216.34" }], passthroughDownload);
    vi.spyOn(adapter as unknown as { fetchAgreementPdf: (p: string) => Promise<Uint8Array> }, "fetchAgreementPdf").mockResolvedValue(new Uint8Array([1]));
    return adapter.createEnvelope({ ...command, title });
  }

  const pauses: number[] = [];
  beforeEach(() => {
    steps.length = 0;
    recordBeforeSend.mockClear();
    vi.stubEnv("FIRMA_API_KEY", "firma_test_key");
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    pauses.length = 0;
    const realSetTimeout = globalThis.setTimeout;
    vi.spyOn(globalThis, "setTimeout").mockImplementation(((run: () => void, ms?: number) => {
      if (ms !== ESIGN_CONFIG.send_check_pause_ms) return realSetTimeout(run, ms);
      pauses.push(ms);
      return realSetTimeout(run, 0);
    }) as typeof setTimeout);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  const CREATED = ["POST /signing-requests", "record", "POST /signing-requests/env_1/send"];
  const CHECKED = [...CREATED, "GET /signing-requests/env_1"];
  const CHECKED_TWICE = [...CHECKED, "GET /signing-requests/env_1"];

  it("records the draft before it is sent, and returns the signer's link", async () => {
    await expect(create(answer(200, { success: true }))).resolves.toEqual({ envelopeId: "env_1", signUrl: "https://app.firma.dev/signing/rec_1" });
    expect(steps).toEqual(CREATED);
    expect(recordBeforeSend).toHaveBeenCalledWith({ provider: "firma", envelopeId: "env_1", providerMode: "test" });
  });

  it("records a live key as live", async () => {
    vi.stubEnv("FIRMA_API_KEY", "firma_live_key");
    await create(answer(200));
    expect(recordBeforeSend).toHaveBeenCalledWith(expect.objectContaining({ providerMode: "live" }));
  });

  it("sends nothing when the record cannot be stored, and does not call it an outage", async () => {
    recordBeforeSend.mockRejectedValueOnce(new Error("insert refused"));
    const err = await create(answer(200)).catch((e: unknown) => e);
    expect(err).toMatchObject({ message: "insert refused" });
    expect(err).not.toHaveProperty("status");
    expect(steps).toEqual(["POST /signing-requests"]);
  });

  it("refuses a key that names no mode, before any request, without quoting it", async () => {
    vi.stubEnv("FIRMA_API_KEY", "legacy_key");
    const err = (await create(answer(200)).catch((e: unknown) => e)) as Error;
    expect(err.message).toBe("FIRMA_API_KEY starts with neither firma_live_ nor firma_test_ (configuration fault)");
    expect(steps).toEqual([]);
  });

  it("counts ALREADY_SENT as sent, without a check", async () => {
    await expect(create(answer(409, { code: "ALREADY_SENT" }))).resolves.toMatchObject({ envelopeId: "env_1" });
    expect(steps).toEqual(CREATED);
  });

  it.each([400, 401, 404, 429])("a refusal with %i sent nothing: it fails with that status and is not checked", async (status) => {
    await expect(create(answer(status))).rejects.toMatchObject({ status });
    expect(steps).toEqual(CREATED);
  });

  // Every send whose outcome is open, with every answer of the check.
  const open: [string, Answer, number | undefined][] = [
    ["409 SEND_IN_PROGRESS", answer(409, { code: "SEND_IN_PROGRESS" }), 409],
    ["408", answer(408), 408],
    ["500", answer(500), 500],
    ["a lost answer", lost, 503],
    ["an unreadable answer", unreadable, undefined],
  ];
  it.each(open)("after %s, Firma's own record says it was sent: success", async (_name, send) => {
    await expect(create(send, answer(200, { status: { sent: true } }))).resolves.toMatchObject({ envelopeId: "env_1" });
    expect(steps).toEqual(CHECKED);
  });
  it.each(open.flatMap(([name, send, status]) => [
    [name, "not sent", send, answer(200, { status: { sent: false } }), status] as const,
    [name, "a record without a status", send, answer(200, {}), status] as const,
    [name, "a refused check", send, answer(500), status] as const,
    [name, "a lost check", send, lost, status] as const,
  ]))("after %s and %s, the send error is thrown", async (_send, _check, send, check, status) => {
    const err = await create(send, check).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as { status?: number }).status).toBe(status);
    expect(steps).toEqual(CHECKED_TWICE);
    expect(pauses).toEqual([ESIGN_CONFIG.send_check_pause_ms]);
  });
  it.each([["not sent yet", answer(200, { status: { sent: false } })], ["a lost check", lost]])("after %s, the second check still finds it sent: success", async (_name, first) => {
    const checks = [first, answer(200, { status: { sent: true } })];
    await expect(create(lost, () => checks.shift()!())).resolves.toMatchObject({ envelopeId: "env_1" });
    expect(steps).toEqual(CHECKED_TWICE);
  });
  it.each([[255, "x".repeat(255)], [256, `${"x".repeat(252)}...`]])("a title of %i characters reaches Firma within its limit", async (length, sent) => {
    await create(answer(200), undefined, "x".repeat(length));
    const body = JSON.parse(String(vi.mocked(fetch).mock.calls[0][1]?.body)) as { name: string };
    expect(body.name).toBe(sent);
  });
});

describe("FirmaAdapter.envelopeState", () => {
  const state = (answer: () => Promise<Response>) => {
    vi.stubEnv("FIRMA_API_KEY", "firma_test_key");
    vi.stubGlobal("fetch", vi.fn(answer));
    return new FirmaAdapter().envelopeState("env_1");
  };
  const json = (body: unknown, status = 200) => async () => new Response(JSON.stringify(body), { status });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it.each([
    [{ finished: true }, "finished"],
    [{ finished: false, sent: true }, "open"],
    [{ finished: true, cancelled: true }, "closed"],
    [{ declined: true }, "closed"],
    [{ expired: true }, "closed"],
    [{}, "open"],
  ])("status %j is %s", async (status, want) => {
    await expect(state(json({ status }))).resolves.toBe(want);
  });
  it("a partly signed document is still open", async () => {
    await expect(state(json({ status: { finished: true }, is_partial: true }))).resolves.toBe("open");
  });
  it.each([["a refusal", json({}, 500)], ["no status", json({})], ["an empty answer", json(null)]])("throws on %s, never guessing a state", async (_name, answer) => {
    await expect(state(answer)).rejects.toThrow(/Firma state/);
  });
});

describe("FirmaAdapter.reopen", () => {
  const signer = { email: "ada@example.test", name: "Ada Creator" };
  const waiting = { status: { sent: true, finished: false } };
  const people = { results: [{ id: "rec_1", email: signer.email, first_name: "Ada", last_name: "Creator" }] };
  const reopen = (providerMode: DraftEnvelope["providerMode"], state: Response, recipients = new Response(JSON.stringify(people))) => {
    vi.stubEnv("FIRMA_API_KEY", "firma_test_key");
    const read = vi.fn(async (url: string) => (url.endsWith("/users") ? recipients : state));
    vi.stubGlobal("fetch", read);
    return { read, answer: new FirmaAdapter().reopen({ provider: "firma", envelopeId: "env_1", providerMode }, signer) };
  };
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("gives the signing address of the waiting agreement to the person it waits for", async () => {
    await expect(reopen("test", new Response(JSON.stringify(waiting))).answer).resolves.toEqual({ state: "open", signUrl: "https://app.firma.dev/signing/rec_1" });
  });

  it("never gives another person's signing address", async () => {
    const other = new Response(JSON.stringify({ results: [{ ...people.results[0], email: "eve@example.test" }] }));
    await expect(reopen("test", new Response(JSON.stringify(waiting)), other).answer).resolves.toEqual({ state: "none" });
  });

  it("asks nothing about an agreement of the other key mode", async () => {
    const { read, answer } = reopen("live", new Response(JSON.stringify(waiting)));
    await expect(answer).resolves.toEqual({ state: "none" });
    expect(read).not.toHaveBeenCalled();
  });

  it.each([[{}], [{ sent: "yes" }]])("stops the request when an open state does not say whether it was sent: %j", async (status) => {
    await expect(reopen("test", new Response(JSON.stringify({ status }))).answer).rejects.toThrow(/whether the agreement was sent/);
  });

  it("stops the request when the state cannot be read", async () => {
    await expect(reopen("test", new Response("{}", { status: 503 })).answer).rejects.toThrow(/Firma state/);
  });
});
