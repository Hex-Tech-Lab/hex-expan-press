// Fail-closed contract tests for the Firma adapter (Wave 5.1, qa-intel
// security rule: the HMAC gate here is authorization-relevant and needs a
// sibling regression test).
import { describe, it, expect, vi, beforeEach, afterEach, beforeAll, afterAll } from "vitest";
import crypto from "node:crypto";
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
import { ESIGN_CONFIG } from "../../../config/esign";
import { EsignCreateOutcomeUnknownError, EsignCreateRetryableError } from "../../../domain/esign/esign_attempt.port.ts";
import { reportPaymentFault } from "../../../../payments/src/fault_reporter.ts";

// Test world only: the attempt store is an in-memory fake (the real one needs the Supabase service role). Its calls are asserted.
const store = vi.hoisted(() => ({
  begin: vi.fn<(attempt: { attemptId: string; creatorId: string; productId: string; createdAt: string }) => Promise<void>>(),
  markCreated: vi.fn<(attemptId: string, providerRequestId: string) => Promise<void>>(),
  markNotCreated: vi.fn<(attemptId: string, reason: string) => Promise<void>>(),
  markUnresolved: vi.fn<(attemptId: string, reason: string) => Promise<void>>(),
  findActiveAttempt: vi.fn<(productId: string) => Promise<{ attemptId: string; status: string } | null>>(),
  resetActiveAttempt: vi.fn<(attemptId: string, reset: { resetBy: string; resetAt: string }) => Promise<void>>(),
}));
vi.mock("../esign_attempt_store.ts", () => ({
  SupabaseEsignCreateAttemptStore: class {
    begin = store.begin;
    markCreated = store.markCreated;
    markNotCreated = store.markNotCreated;
    markUnresolved = store.markUnresolved;
    findActiveAttempt = store.findActiveAttempt;
    resetActiveAttempt = store.resetActiveAttempt;
  },
}));
vi.mock("../../../../payments/src/fault_reporter.ts", () => ({ reportPaymentFault: vi.fn() }));

function resetStore(): void {
  for (const method of [store.begin, store.markCreated, store.markNotCreated, store.markUnresolved, store.findActiveAttempt, store.resetActiveAttempt]) {
    method.mockReset();
  }
  for (const method of [store.begin, store.markCreated, store.markNotCreated, store.markUnresolved, store.resetActiveAttempt]) {
    method.mockResolvedValue(undefined);
  }
  // No active attempt for the product by default (the single-active-attempt guard lets the create through).
  store.findActiveAttempt.mockResolvedValue(null);
}

const SECRET = "test-webhook-secret";

function signedBody(payload: unknown, secret = SECRET): { body: string; headers: Record<string, string> } {
  const body = JSON.stringify(payload);
  const signature = crypto.createHmac("sha256", secret).update(body).digest("hex");
  return { body, headers: { "x-firma-signature": signature, "content-type": "application/json" } };
}

function completedPayload(metadata: Record<string, string>): unknown {
  return {
    type: "signing_request.completed",
    data: { signing_request: { id: "env_123", document_sha256: "abc123hash", metadata } },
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
    expect(result.event?.eventType).toBe("envelope.completed");
    expect(result.event?.metadata).toEqual({ productId: "p1", userId: "u1" });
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

  it("PUTs the raw PDF bytes with service-role headers and verifies with a read-back GET", async () => {
    vi.stubEnv("SUPABASE_URL", SUPABASE_URL);
    vi.stubEnv("SUPABASE_SECRET_KEY", SUPABASE_KEY);
    const fetchMock = vi.fn((input: unknown, init?: { method?: string }) =>
      init?.method === "PUT"
        ? Promise.resolve(jsonResponse(200, {}))
        : Promise.resolve(bytesResponse(200, EVIDENCE_BYTES)),
    );
    vi.stubGlobal("fetch", fetchMock);
    const adapter = new FirmaAdapter(async () => [{ address: "93.184.216.34" }], passthroughDownload);

    await expect(adapter.uploadConsentEvidence("user_9/env_f125.pdf", EVIDENCE_BYTES)).resolves.toBeUndefined();

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [putUrl, putInit] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(putUrl).toBe(`${SUPABASE_URL}/storage/v1/object/consents/user_9/env_f125.pdf`);
    expect(putInit.method).toBe("PUT");
    expect(putInit.headers).toMatchObject({
      apikey: SUPABASE_KEY,
      Authorization: `Bearer ${SUPABASE_KEY}`,
      "Content-Type": "application/pdf",
      "x-upsert": "true",
    });
    const uploadedBytes = new Uint8Array(putInit.body as Uint8Array);
    expect(uploadedBytes).toEqual(EVIDENCE_BYTES);
    const [verifyUrl] = fetchMock.mock.calls[1] as unknown as [string];
    expect(verifyUrl).toBe(`${SUPABASE_URL}/storage/v1/object/consents/user_9/env_f125.pdf`);
  });

  it("throws on a failed PUT and never runs the verification GET", async () => {
    vi.stubEnv("SUPABASE_URL", SUPABASE_URL);
    vi.stubEnv("SUPABASE_SECRET_KEY", SUPABASE_KEY);
    const fetchMock = vi.fn(() => Promise.resolve(jsonResponse(500, { error: "storage down" })));
    vi.stubGlobal("fetch", fetchMock);
    const adapter = new FirmaAdapter(async () => [{ address: "93.184.216.34" }], passthroughDownload);

    await expect(adapter.uploadConsentEvidence("user_9/env_f125.pdf", EVIDENCE_BYTES)).rejects.toThrow(
      /Consent evidence upload failed \(500\)/,
    );
    expect(fetchMock).toHaveBeenCalledTimes(1); // PUT only
  });

  it("throws when the read-back verification GET is not 200", async () => {
    vi.stubEnv("SUPABASE_URL", SUPABASE_URL);
    vi.stubEnv("SUPABASE_SECRET_KEY", SUPABASE_KEY);
    const fetchMock = vi.fn((input: unknown, init?: { method?: string }) =>
      init?.method === "PUT"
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
      init?.method === "PUT"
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
});

// createEnvelope (T7): the create is at-most-once. Every attempt is recorded before the call. An ambiguous outcome is reconciled by
// the attempt marker, never by a second create. Test world only: the attempt store is an in-memory fake, and the fault reporter is a mock.
const MARKER_PREFIX = "Creator Publishing Agreement ";
const CREATOR_ID = "5f0c1d2e-3a4b-4c5d-8e6f-7a8b9c0d1e2f";
const PRODUCT_ID = "9a1b2c3d-4e5f-4a6b-8c7d-0e1f2a3b4c5d";
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const command = {
  agreementPath: "agreements/ann.pdf",
  agreementTitle: "Creator Publishing Agreement",
  signers: [{ name: "Ann Lee", email: "ann@example.com" }],
  metadata: { userId: CREATOR_ID, productId: PRODUCT_ID },
  redirectUrl: "https://example.com/done",
  webhookUrl: "https://example.com/webhook",
};

type Stored = { id: string; name: string; recipientId: string };
type CallLog = { mock: { calls: unknown[][] } };

function adapterWithPdf(): FirmaAdapter {
  const adapter = new FirmaAdapter(async () => [{ address: "93.184.216.34" }], passthroughDownload);
  vi.spyOn(adapter as unknown as { fetchAgreementPdf: (p: string) => Promise<Uint8Array> }, "fetchAgreementPdf").mockResolvedValue(new Uint8Array([1, 2, 3]));
  return adapter;
}

/** The attempt marker the adapter put in the request name. */
function markerOf(init: RequestInit | undefined): string {
  const name = (JSON.parse(String(init?.body)) as { name: string }).name;
  return name.slice(MARKER_PREFIX.length);
}

/** The attempt id the adapter recorded for the (first) call in this test. */
function attemptOf(): string {
  const [attempt] = store.begin.mock.calls[0] ?? [];
  if (!attempt) throw new Error("no attempt was recorded");
  return attempt.attemptId;
}

function createUrls(fetchMock: CallLog): string[] {
  return fetchMock.mock.calls.map((call) => String(call[0])).filter((url) => new URL(url).pathname.endsWith("/signing-requests/create-and-send"));
}

function lookupUrls(fetchMock: CallLog): string[] {
  return fetchMock.mock.calls.map((call) => String(call[0])).filter((url) => new URL(url).pathname.endsWith("/signing-requests"));
}

/** Routes the global fetch the way Firma behaves. POST create-and-send runs `create`. GET /signing-requests answers from `stored`
 *  with a partial, case-insensitive name match, or with `listStatus` when the lookup itself is down. */
function routeFirma(create: (init: RequestInit) => Promise<Response>, stored: Stored[] = [], listStatus = 200) {
  return vi.fn(async (input: unknown, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith("/signing-requests/create-and-send")) return create(init ?? {});
    if (url.pathname.endsWith("/signing-requests")) {
      if (listStatus !== 200) return new Response("lookup down", { status: listStatus });
      const name = (url.searchParams.get("name") ?? "").toLowerCase();
      const results = stored
        .filter((s) => s.name.toLowerCase().includes(name))
        .map((s) => ({ id: s.id, name: s.name, status: "sent", recipients: [{ id: s.recipientId }] }));
      return Response.json({ results, pagination: { current_page: 1, page_size: 50, total_count: results.length, total_pages: 1 } });
    }
    throw new Error(`unexpected request ${url.pathname}`);
  });
}

const abortError = () => Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" });
const dnsFailure = () => Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("getaddrinfo ENOTFOUND api.firma.dev"), { code: "ENOTFOUND" }) });
const refusedFailure = () => Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }) });

/** A create that reaches Firma (the request now exists there) and then fails on the way back to the adapter. */
function createThenLoseResponse(stored: Stored[], id: string, recipientId: string) {
  return async (init: RequestInit): Promise<Response> => {
    stored.push({ id, name: `${MARKER_PREFIX}${markerOf(init)}`, recipientId });
    throw abortError();
  };
}

describe("FirmaAdapter.createEnvelope: configuration and storage faults are not create outcomes", () => {
  beforeEach(resetStore);
  afterEach(() => {
    vi.unstubAllGlobals();
    delete process.env.FIRMA_API_KEY;
    delete process.env.FIRMA_API_BASE;
    delete process.env.SUPABASE_URL;
    delete process.env.SUPABASE_SECRET_KEY;
  });

  it("a non-HTTPS base is a configuration fault: no attempt is recorded and no request is sent", async () => {
    process.env.FIRMA_API_KEY = "test_key";
    process.env.FIRMA_API_BASE = "http://insecure.example.com/api";
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const err = await adapterWithPdf().createEnvelope(command).catch((e: unknown) => e) as Error;
    expect(err.message).toContain("Disallowed protocol");
    expect(store.begin).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("a malformed base URL is a configuration fault: a TypeError before any attempt or request", async () => {
    process.env.FIRMA_API_KEY = "test_key";
    process.env.FIRMA_API_BASE = "not a url";
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const err = await adapterWithPdf().createEnvelope(command).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TypeError);
    expect(store.begin).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("a storage HTTP failure while fetching the agreement PDF is not the provider: no attempt, no create", async () => {
    process.env.FIRMA_API_KEY = "test_key";
    process.env.SUPABASE_URL = "https://project.supabase.co";
    process.env.SUPABASE_SECRET_KEY = "storage_secret";
    const fetchMock = vi.fn(async (input: unknown) => {
      if (String(input).includes("create-and-send")) throw new Error("create-and-send must not be reached");
      return new Response("storage down", { status: 500 });
    });
    vi.stubGlobal("fetch", fetchMock);
    const adapter = new FirmaAdapter(async () => [{ address: "93.184.216.34" }], passthroughDownload);
    const err = await adapter.createEnvelope(command).catch((e: unknown) => e) as Error;
    expect(err.message).toContain("Agreement PDF fetch failed (500)");
    expect(store.begin).not.toHaveBeenCalled();
    expect(fetchMock.mock.calls.some(([input]) => String(input).includes("create-and-send"))).toBe(false);
  });

  it("a missing FIRMA_API_KEY is a configuration fault: no attempt, no request", async () => {
    vi.stubEnv("FIRMA_API_KEY", "");
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const err = await adapterWithPdf().createEnvelope(command).catch((e: unknown) => e) as Error;
    expect(err.message).toBe("FIRMA_API_KEY is not configured");
    expect(store.begin).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("a FIRMA_API_KEY with a control character is a configuration fault: the value is never echoed", async () => {
    vi.stubEnv("FIRMA_API_KEY", "key\r\nX-Injected: 1");
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const err = await adapterWithPdf().createEnvelope(command).catch((e: unknown) => e) as Error;
    expect(err.message).toBe("FIRMA_API_KEY contains a character that is not printable ASCII (configuration fault)");
    expect(err.message).not.toContain("X-Injected");
    expect(store.begin).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("a FIRMA_API_KEY with a non-ASCII character (a pasted curly quote) is a configuration fault", async () => {
    vi.stubEnv("FIRMA_API_KEY", "key”");
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const err = await adapterWithPdf().createEnvelope(command).catch((e: unknown) => e) as Error;
    expect(err.message).toBe("FIRMA_API_KEY contains a character that is not printable ASCII (configuration fault)");
    expect(store.begin).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("a missing creator id is a configuration fault: the attempt row needs it, so nothing is recorded or sent", async () => {
    process.env.FIRMA_API_KEY = "test_key";
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const err = await adapterWithPdf().createEnvelope({ ...command, metadata: {} }).catch((e: unknown) => e) as Error;
    expect(err.message).toContain("metadata.userId is required");
    expect(store.begin).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("FirmaAdapter.createEnvelope: at-most-once create with reconciliation by attempt marker (T7)", () => {
  beforeEach(() => {
    process.env.FIRMA_API_KEY = "test_key";
    resetStore();
    vi.mocked(reportPaymentFault).mockClear();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    delete process.env.FIRMA_API_KEY;
  });

  it("success: the attempt is recorded before the call, the id is stored, and the signing link is returned", async () => {
    const fetchMock = routeFirma(async () => Response.json({ id: "sr_ok", status: "sent", recipients: [{ id: "rcp_ok" }] }, { status: 201 }));
    vi.stubGlobal("fetch", fetchMock);
    const result = await adapterWithPdf().createEnvelope(command);
    expect(result).toEqual({ envelopeId: "sr_ok", signUrl: "https://app.firma.dev/signing/rcp_ok" });
    const [attempt] = store.begin.mock.calls[0] ?? [];
    expect(attempt?.creatorId).toBe(CREATOR_ID);
    expect(attempt?.attemptId).toMatch(UUID_RE);
    expect(attempt?.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    expect(store.begin.mock.invocationCallOrder[0]).toBeLessThan(fetchMock.mock.invocationCallOrder[0]);
    const sent = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body)) as { name: string };
    expect(sent.name).toBe(`${MARKER_PREFIX}${attempt?.attemptId}`);
    expect(sent.name.length).toBeLessThanOrEqual(255);
    expect(store.markCreated).toHaveBeenCalledWith(attempt?.attemptId, "sr_ok");
    expect(store.markNotCreated).not.toHaveBeenCalled();
    expect(createUrls(fetchMock)).toHaveLength(1);
  });

  it("each call gets its own attempt marker", async () => {
    vi.stubGlobal("fetch", routeFirma(async () => Response.json({ id: "sr_x", status: "sent", recipients: [{ id: "rcp_x" }] }, { status: 201 })));
    const adapter = adapterWithPdf();
    await adapter.createEnvelope(command);
    await adapter.createEnvelope(command);
    const [first, second] = store.begin.mock.calls.map((call) => call[0].attemptId);
    expect(first).not.toBe(second);
  });

  it.each([
    { code: "ENOTFOUND", make: dnsFailure },
    { code: "ECONNREFUSED", make: refusedFailure },
  ])("$code before the send is a definite pre-send failure: not created, retryable, no lookup", async ({ code, make }) => {
    const fetchMock = routeFirma(async () => { throw make(); });
    vi.stubGlobal("fetch", fetchMock);
    const err = await adapterWithPdf().createEnvelope(command).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(EsignCreateRetryableError);
    expect((err as EsignCreateRetryableError).retryable).toBe(true);
    expect(store.markNotCreated).toHaveBeenCalledWith(attemptOf(), expect.stringContaining(code));
    expect(createUrls(fetchMock)).toHaveLength(1);
    expect(lookupUrls(fetchMock)).toHaveLength(0);
  });

  it("an ambiguous timeout where the marker lookup finds the request: created from the lookup, and no second create", async () => {
    const stored: Stored[] = [];
    const fetchMock = routeFirma(createThenLoseResponse(stored, "sr_kept", "rcp_kept"), stored);
    vi.stubGlobal("fetch", fetchMock);
    const result = await adapterWithPdf().createEnvelope(command);
    expect(result).toEqual({ envelopeId: "sr_kept", signUrl: "https://app.firma.dev/signing/rcp_kept" });
    expect(createUrls(fetchMock)).toHaveLength(1);
    expect(lookupUrls(fetchMock)[0]).toContain(`name=${attemptOf()}`);
    expect(store.markCreated).toHaveBeenCalledWith(attemptOf(), "sr_kept");
    expect(store.markNotCreated).not.toHaveBeenCalled();
    expect(vi.mocked(reportPaymentFault)).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ level: "warning", tags: expect.objectContaining({ path: "reconciled_created" }) }),
    );
  });

  it("an ambiguous timeout where the marker lookup finds nothing: not created, retryable, one create only", async () => {
    const fetchMock = routeFirma(async () => { throw abortError(); }, []);
    vi.stubGlobal("fetch", fetchMock);
    const err = await adapterWithPdf().createEnvelope(command).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(EsignCreateRetryableError);
    expect(store.markNotCreated).toHaveBeenCalledWith(attemptOf(), expect.stringContaining("no request carries the marker"));
    expect(createUrls(fetchMock)).toHaveLength(1);
    expect(lookupUrls(fetchMock)).toHaveLength(1);
  });

  it.each([400, 401, 402, 404, 413, 422])("%i from create-and-send is a definite rejection: not created, retryable, never reconciled", async (status) => {
    const fetchMock = routeFirma(async () => new Response("rejected by Firma", { status }));
    vi.stubGlobal("fetch", fetchMock);
    const err = await adapterWithPdf().createEnvelope(command).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(EsignCreateRetryableError);
    expect((err as Error).message).toContain(`(${status})`);
    // The status stays on the error: the dashboard action reads it to show the credits message (402 Payment Required).
    expect((err as { status?: number }).status).toBe(status);
    expect(store.markNotCreated).toHaveBeenCalledWith(attemptOf(), expect.stringContaining(`(${status})`));
    expect(createUrls(fetchMock)).toHaveLength(1);
    expect(lookupUrls(fetchMock)).toHaveLength(0);
  });

  it.each([408, 429, 500, 503])("%i from create-and-send may have created the request: reconciled, and the lookup finds it", async (status) => {
    const stored: Stored[] = [];
    const fetchMock = routeFirma(async (init) => {
      stored.push({ id: "sr_r", name: `${MARKER_PREFIX}${markerOf(init)}`, recipientId: "rcp_r" });
      return new Response("busy", { status });
    }, stored);
    vi.stubGlobal("fetch", fetchMock);
    const result = await adapterWithPdf().createEnvelope(command);
    expect(result.envelopeId).toBe("sr_r");
    expect(createUrls(fetchMock)).toHaveLength(1);
    expect(store.markCreated).toHaveBeenCalledWith(attemptOf(), "sr_r");
    expect(store.markNotCreated).not.toHaveBeenCalled();
  });

  it.each([500, 503])("%i from create-and-send with no request in the lookup: not created, retryable", async (status) => {
    const fetchMock = routeFirma(async () => new Response("server error", { status }), []);
    vi.stubGlobal("fetch", fetchMock);
    const err = await adapterWithPdf().createEnvelope(command).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(EsignCreateRetryableError);
    expect(store.markNotCreated).toHaveBeenCalledWith(attemptOf(), expect.stringContaining(`(${status})`));
    expect(createUrls(fetchMock)).toHaveLength(1);
  });

  it("a 409 that names the kept request: created from the lookup, with the kept id matching it", async () => {
    const stored: Stored[] = [];
    const fetchMock = routeFirma(async (init) => {
      stored.push({ id: "sr_kept409", name: `${MARKER_PREFIX}${markerOf(init)}`, recipientId: "rcp_409" });
      return Response.json({ code: "ALREADY_SENT", signing_request_id: "sr_kept409" }, { status: 409 });
    }, stored);
    vi.stubGlobal("fetch", fetchMock);
    const result = await adapterWithPdf().createEnvelope(command);
    expect(result.envelopeId).toBe("sr_kept409");
    expect(createUrls(fetchMock)).toHaveLength(1);
    expect(store.markCreated).toHaveBeenCalledWith(attemptOf(), "sr_kept409");
  });

  it("a 409 that names a kept request the lookup does not show: unresolved, never retried", async () => {
    const fetchMock = routeFirma(async () => Response.json({ code: "SEND_EFFECTS_EXIST", signing_request_id: "sr_ghost" }, { status: 409 }), []);
    vi.stubGlobal("fetch", fetchMock);
    const err = await adapterWithPdf().createEnvelope(command).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(EsignCreateOutcomeUnknownError);
    expect((err as EsignCreateOutcomeUnknownError).retryable).toBe(false);
    expect(store.markUnresolved).toHaveBeenCalledWith(attemptOf(), expect.stringContaining("does not match"));
    expect(store.markNotCreated).not.toHaveBeenCalled();
    expect(createUrls(fetchMock)).toHaveLength(1);
    expect(vi.mocked(reportPaymentFault)).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ tags: expect.objectContaining({ path: "reconcile_kept_mismatch" }) }),
    );
  });

  it("an ambiguous timeout where the lookup itself fails: unresolved, and no second create", async () => {
    const fetchMock = routeFirma(async () => { throw new TypeError("fetch failed"); }, [], 500);
    vi.stubGlobal("fetch", fetchMock);
    const err = await adapterWithPdf().createEnvelope(command).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(EsignCreateOutcomeUnknownError);
    expect(store.markUnresolved).toHaveBeenCalledWith(attemptOf(), expect.stringContaining("lookup by marker failed"));
    expect(store.markNotCreated).not.toHaveBeenCalled();
    expect(createUrls(fetchMock)).toHaveLength(1);
    expect(vi.mocked(reportPaymentFault)).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ tags: expect.objectContaining({ path: "reconcile_lookup_failed" }) }),
    );
  });

  it("two requests carrying one marker: unresolved and reported, because a second legal request exists", async () => {
    const stored: Stored[] = [];
    const fetchMock = routeFirma(async (init) => {
      const name = `${MARKER_PREFIX}${markerOf(init)}`;
      stored.push({ id: "sr_dup_1", name, recipientId: "rcp_1" }, { id: "sr_dup_2", name, recipientId: "rcp_2" });
      throw abortError();
    }, stored);
    vi.stubGlobal("fetch", fetchMock);
    const err = await adapterWithPdf().createEnvelope(command).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(EsignCreateOutcomeUnknownError);
    expect(store.markUnresolved).toHaveBeenCalledWith(attemptOf(), expect.stringContaining("2 requests carry this marker"));
    expect(createUrls(fetchMock)).toHaveLength(1);
    expect(vi.mocked(reportPaymentFault)).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ tags: expect.objectContaining({ path: "reconcile_duplicate_marker" }) }),
    );
  });

  it("a 2xx response with no id is reconciled by the lookup, not created again", async () => {
    const stored: Stored[] = [];
    const fetchMock = routeFirma(async (init) => {
      stored.push({ id: "sr_noid", name: `${MARKER_PREFIX}${markerOf(init)}`, recipientId: "rcp_noid" });
      return Response.json({ status: "sent" }, { status: 201 });
    }, stored);
    vi.stubGlobal("fetch", fetchMock);
    const result = await adapterWithPdf().createEnvelope(command);
    expect(result.envelopeId).toBe("sr_noid");
    expect(createUrls(fetchMock)).toHaveLength(1);
  });

  it("a 2xx response whose body cannot be read is reconciled by the lookup", async () => {
    const stored: Stored[] = [];
    const fetchMock = routeFirma(async (init) => {
      stored.push({ id: "sr_unread", name: `${MARKER_PREFIX}${markerOf(init)}`, recipientId: "rcp_unread" });
      return new Response("not json", { status: 201 });
    }, stored);
    vi.stubGlobal("fetch", fetchMock);
    const result = await adapterWithPdf().createEnvelope(command);
    expect(result.envelopeId).toBe("sr_unread");
    expect(createUrls(fetchMock)).toHaveLength(1);
    expect(vi.mocked(reportPaymentFault)).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ tags: expect.objectContaining({ path: "create_success_body_unreadable" }) }),
    );
  });

  it("an attempt that cannot be recorded sends nothing and is retryable", async () => {
    store.begin.mockRejectedValueOnce(new Error("insert refused"));
    const fetchMock = routeFirma(async () => Response.json({ id: "sr_never", recipients: [{ id: "rcp" }] }, { status: 201 }));
    vi.stubGlobal("fetch", fetchMock);
    const err = await adapterWithPdf().createEnvelope(command).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(EsignCreateRetryableError);
    expect(createUrls(fetchMock)).toHaveLength(0);
    expect(vi.mocked(reportPaymentFault)).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ tags: expect.objectContaining({ path: "attempt_begin_failed" }) }),
    );
  });

  it("a failed store write after a successful create still returns the link, and the failure is reported", async () => {
    store.markCreated.mockRejectedValueOnce(new Error("update refused"));
    vi.stubGlobal("fetch", routeFirma(async () => Response.json({ id: "sr_stored", recipients: [{ id: "rcp_stored" }] }, { status: 201 })));
    const result = await adapterWithPdf().createEnvelope(command);
    expect(result).toEqual({ envelopeId: "sr_stored", signUrl: "https://app.firma.dev/signing/rcp_stored" });
    expect(vi.mocked(reportPaymentFault)).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ tags: expect.objectContaining({ path: "created_store_failed" }) }),
    );
  });

  it("an undici UND_ERR_INVALID_ARG refusal is rethrown as is and recorded as not created", async () => {
    const invalidArg = Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("invalid header"), { code: "UND_ERR_INVALID_ARG" }) });
    const fetchMock = routeFirma(async () => { throw invalidArg; });
    vi.stubGlobal("fetch", fetchMock);
    const err = await adapterWithPdf().createEnvelope(command).catch((e: unknown) => e);
    expect(err).toBe(invalidArg);
    expect(store.markNotCreated).toHaveBeenCalledWith(attemptOf(), "UND_ERR_INVALID_ARG");
    expect(createUrls(fetchMock)).toHaveLength(1);
    expect(vi.mocked(reportPaymentFault)).toHaveBeenCalledWith(
      invalidArg,
      expect.objectContaining({ tags: expect.objectContaining({ path: "attempt_refused_invalid_arg" }) }),
    );
  });

  it.each([
    { label: "with zero valid matches", results: (marker: string) => [{ name: marker }] },
    { label: "beside one valid match", results: (marker: string) => [{ name: marker }, { id: "sr_valid", name: marker, recipients: [{ id: "rcp_valid" }] }] },
  ])("a lookup item without a string id or name ($label) is fail-closed: unresolved and reported, never recorded as absent and never retried", async ({ results }) => {
    let marker = "";
    const fetchMock = vi.fn(async (input: unknown, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/signing-requests/create-and-send")) {
        marker = markerOf(init);
        throw abortError();
      }
      if (url.pathname.endsWith("/signing-requests")) {
        return Response.json({ results: results(marker), pagination: { current_page: 1, page_size: 50, total_count: 2, total_pages: 1 } });
      }
      throw new Error(`unexpected request ${url.pathname}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    const err = await adapterWithPdf().createEnvelope(command).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(EsignCreateOutcomeUnknownError);
    expect((err as EsignCreateOutcomeUnknownError).retryable).toBe(false);
    expect(store.markUnresolved).toHaveBeenCalledWith(attemptOf(), expect.stringContaining("without a string id or name"));
    expect(store.markNotCreated).not.toHaveBeenCalled();
    expect(store.markCreated).not.toHaveBeenCalled();
    expect(createUrls(fetchMock)).toHaveLength(1);
    expect(vi.mocked(reportPaymentFault)).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ tags: expect.objectContaining({ path: "reconcile_malformed_items" }) }),
    );
  });

  it("a 409 whose body is not JSON is reported, not read as 'no request kept' silently", async () => {
    const fetchMock = routeFirma(async () => new Response("<html>conflict</html>", { status: 409 }), []);
    vi.stubGlobal("fetch", fetchMock);
    await adapterWithPdf().createEnvelope(command).catch(() => undefined);
    expect(vi.mocked(reportPaymentFault)).toHaveBeenCalledWith(
      expect.any(SyntaxError),
      expect.objectContaining({ level: "warning", tags: expect.objectContaining({ path: "kept_request_unparseable" }) }),
    );
  });

  it("the create-and-send carries the deadline from ESIGN_CONFIG", async () => {
    const timeoutSpy = vi.spyOn(AbortSignal, "timeout");
    const fetchMock = routeFirma(async () => { throw new TypeError("fetch failed"); }, [], 500);
    vi.stubGlobal("fetch", fetchMock);
    await adapterWithPdf().createEnvelope(command).catch(() => undefined);
    const createCall = fetchMock.mock.calls.find((call) => String(call[0]).endsWith("/signing-requests/create-and-send"));
    expect((createCall?.[1] as RequestInit | undefined)?.signal).toBeInstanceOf(AbortSignal);
    expect(timeoutSpy).toHaveBeenCalledWith(ESIGN_CONFIG.create_envelope_timeout_ms);
    timeoutSpy.mockRestore();
  });
});

describe("FirmaAdapter download rejections and cleanup failures are reported, never console-only (H3, H4)", () => {
  const DOC_URL = "https://docs.firma.test/object/sign/consents/final.pdf?token=jwt";
  const PDF_BYTES = new TextEncoder().encode("%PDF-1.7 test document");

  beforeEach(() => {
    vi.mocked(reportPaymentFault).mockClear();
    vi.stubEnv("FIRMA_API_KEY", "unit-firma-key");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  /** The resource GET returns a finished envelope whose final URL is DOC_URL. Any other request is answered by onDocument. */
  function stubFirma(onDocument: () => Promise<Response>) {
    const fetchMock = vi.fn((input: unknown) => {
      if (String(input).includes("/signing-requests/")) {
        return Promise.resolve(jsonResponse(200, {
          id: "env_rep",
          status: { sent: true, finished: true, cancelled: false, declined: false, expired: false },
          final_document_download_url: DOC_URL,
        }));
      }
      return onDocument();
    });
    vi.stubGlobal("fetch", fetchMock);
    return fetchMock;
  }

  /** The `path` tag of every report the fault reporter received. */
  function reportedPaths(): string[] {
    return vi.mocked(reportPaymentFault).mock.calls.map(([, context]) => (context as { tags?: { path?: string } }).tags?.path ?? "");
  }

  const PUBLIC_HOST_ADDRESS = "93.184.216.34";
  const NO_DOCUMENT = "did not yield PDF bytes within the 20 MiB cap";

  it("H3: an unparseable final download URL is reported (download_url_unparseable) and refused before any fetch", async () => {
    const fetchMock = vi.fn(() => Promise.resolve(jsonResponse(200, {
      id: "env_rep",
      status: { sent: true, finished: true, cancelled: false, declined: false, expired: false },
      final_document_download_url: "https://exa mple.test/final.pdf", // starts with http (passes the presence check) but the host has a space: new URL() throws
    })));
    vi.stubGlobal("fetch", fetchMock);
    const adapter = new FirmaAdapter(async () => [{ address: PUBLIC_HOST_ADDRESS }], passthroughDownload);

    await expect(adapter.fetchCompletedDocument("env_rep")).rejects.toThrow("failed the HTTPS/SSRF validation");
    expect(reportedPaths()).toContain("download_url_unparseable");
    expect(fetchMock).toHaveBeenCalledTimes(1); // resource GET only
  });

  it("H4: an unreadable Firma resource body is reported (resource_body_unreadable) and the download still fails closed", async () => {
    vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(new Response("<html>not json</html>", { status: 200 }))));
    const adapter = new FirmaAdapter(async () => [{ address: PUBLIC_HOST_ADDRESS }], passthroughDownload);

    await expect(adapter.fetchCompletedDocument("env_rep")).rejects.toThrow();
    expect(reportedPaths()).toContain("resource_body_unreadable");
  });

  it("H3: a host that fails to resolve is reported (download_host_resolution_failed) and the download fails closed", async () => {
    stubFirma(() => Promise.resolve(bytesResponse(200, PDF_BYTES)));
    const adapter = new FirmaAdapter(async () => { throw new Error("ENOTFOUND (simulated resolver outage)"); }, passthroughDownload);

    await expect(adapter.fetchCompletedDocument("env_rep")).rejects.toThrow(NO_DOCUMENT);
    expect(reportedPaths()).toContain("download_host_resolution_failed");
  });

  it("H3: a host that resolves to zero addresses is reported (download_host_no_addresses)", async () => {
    stubFirma(() => Promise.resolve(bytesResponse(200, PDF_BYTES)));
    const adapter = new FirmaAdapter(async () => [], passthroughDownload);

    await expect(adapter.fetchCompletedDocument("env_rep")).rejects.toThrow(NO_DOCUMENT);
    expect(reportedPaths()).toContain("download_host_no_addresses");
  });

  it("H3: a host that resolves into a forbidden range is reported at the address and at the candidate (SSRF), and never fetched", async () => {
    const fetchMock = stubFirma(() => Promise.resolve(bytesResponse(200, PDF_BYTES)));
    const adapter = new FirmaAdapter(async () => [{ address: "169.254.169.254" }], passthroughDownload);

    await expect(adapter.fetchCompletedDocument("env_rep")).rejects.toThrow(NO_DOCUMENT);
    expect(reportedPaths()).toEqual(expect.arrayContaining(["download_host_forbidden_address", "download_candidate_ssrf_rejected"]));
    expect(fetchMock).toHaveBeenCalledTimes(1); // resource GET only
  });

  it("H3: a candidate whose bytes are not a PDF is reported (download_candidate_not_pdf)", async () => {
    stubFirma(() => Promise.resolve(bytesResponse(200, new TextEncoder().encode("<html>not a pdf</html>"))));
    const adapter = new FirmaAdapter(async () => [{ address: PUBLIC_HOST_ADDRESS }], passthroughDownload);

    await expect(adapter.fetchCompletedDocument("env_rep")).rejects.toThrow(NO_DOCUMENT);
    expect(reportedPaths()).toContain("download_candidate_not_pdf");
  });

  it("H3: a candidate the host answers with a non-2xx status is reported (download_candidate_rejected)", async () => {
    stubFirma(() => Promise.resolve(new Response("gone", { status: 404 })));
    const adapter = new FirmaAdapter(async () => [{ address: PUBLIC_HOST_ADDRESS }], passthroughDownload);

    await expect(adapter.fetchCompletedDocument("env_rep")).rejects.toThrow(NO_DOCUMENT);
    expect(reportedPaths()).toContain("download_candidate_rejected");
  });

  it("H3: a candidate whose transfer throws is reported with its cause (download_candidate_threw)", async () => {
    stubFirma(() => Promise.reject(new TypeError("fetch failed")));
    const adapter = new FirmaAdapter(async () => [{ address: PUBLIC_HOST_ADDRESS }], passthroughDownload);

    await expect(adapter.fetchCompletedDocument("env_rep")).rejects.toThrow(NO_DOCUMENT);
    expect(reportedPaths()).toContain("download_candidate_threw");
  });

  it("H4: a dispatcher that fails to close after a complete download is reported (download_dispatcher_close_failed), and the verified bytes are still returned", async () => {
    stubFirma(() => Promise.reject(new Error("unused: the download seam answers")));
    const adapter = new FirmaAdapter(
      async () => [{ address: PUBLIC_HOST_ADDRESS }],
      async () => bytesResponse(200, PDF_BYTES),
      () => ({ close: async () => { throw new Error("close refused"); } }),
    );

    const bytes = await adapter.fetchCompletedDocument("env_rep");
    expect(Buffer.from(bytes.slice(0, 5)).toString("latin1")).toBe("%PDF-");
    expect(reportedPaths()).toContain("download_dispatcher_close_failed");
  });

  it("H4: a rejected download whose body cannot be cancelled is reported (download_body_cancel_failed), and the download is still rejected", async () => {
    stubFirma(() => Promise.reject(new Error("unused: the download seam answers")));
    const rejected = { ok: false, status: 500, headers: new Headers(), body: { cancel: async () => { throw new Error("cancel refused"); } } } as unknown as Response;
    const adapter = new FirmaAdapter(async () => [{ address: PUBLIC_HOST_ADDRESS }], async () => rejected);

    await expect(adapter.fetchCompletedDocument("env_rep")).rejects.toThrow(NO_DOCUMENT);
    expect(reportedPaths()).toContain("download_body_cancel_failed");
  });
});
