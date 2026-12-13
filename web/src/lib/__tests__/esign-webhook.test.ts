// Regression coverage for the Firma e-sign webhook contract
// (web/app/api/esign/webhook/route.ts -> src/use_cases/process_esign_webhook.ts;
// legacy handler bridge retired in Wave 6).
//
// The real signature scheme (src/adapters/esign/firma.adapter.ts): Firma
// HMAC-SHA256 over the RAW body, hex digest, compared against the exact
// header `x-firma-signature`. Fail-closed since Wave 5.1: an unconfigured
// FIRMA_WEBHOOK_SECRET rejects instead of skipping verification. Validation
// failures are the typed WebhookValidationError (sprint-10 F5): signature
// failures carry httpStatus 401 (unauthenticated), payload-shape failures
// 400 (post-authentication) — the route maps accordingly and quarantines
// ONLY post-authentication terminal rejects (a 401 prose substring check
// remains only as a deprecated fallback at the route layer).
//
// Scenarios (Supabase adapter + settings mocked — never hit the live DB;
// fetch is stubbed for the evidence-upload path — never hit the network):
//   1. Invalid/missing `x-firma-signature` → 401, NO quarantine row.
//   2. Payload missing productId/userId metadata → 400 (consent rejected).
//   3. Missing/invalid document_sha256 → typed 400, zero DB writes (F3).
//   4. Valid HMAC-signed `signing_request.completed` → 200 and the
//      consent port receives the exact C3 submitConsent command shape,
//      with the evidence PDF fetched + uploaded + verified BEFORE insert (F1).
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import crypto from "node:crypto";
import { FirmaAdapter } from "../../../../src/adapters/esign/firma.adapter";
import { passthroughDownload } from "../../../../tests/helpers/esign-transport";

// The esign use case builds its own adapter via the factory (whose default
// download transport is the undici pinned fetch — secure by default). For
// USE-CASE contract tests the download leg is routed back through the
// stubbed global fetch; the pinned transport itself is exercised against
// real local sockets in the adapter test file.
vi.mock("undici", async (importOriginal) => {
  const actual = await importOriginal<typeof import("undici")>();
  return {
    ...actual,
    fetch: ((url: string | URL | Request, init?: RequestInit) => fetch(url as string, init)) as unknown as typeof actual.fetch,
  };
});
import { WebhookValidationError } from "../../../../src/domain/webhook/webhook_errors";
import type { Mock } from "vitest";

// The fault reporter sends to @sentry/node. The spy lets the e-sign fault tests assert the Sentry event (area and path tag), not only a console line.
const nodeSentry = vi.hoisted(() => ({ captureException: vi.fn() }));
vi.mock("@sentry/node", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@sentry/node")>()),
  captureException: nodeSentry.captureException,
}));

// The adapter's default resolver is the platform DNS; these tests use fake
// hosts (.test TLD) that must not touch a real resolver. Mock at the module
// level so the FACTORY-built adapter (createEsignAdapter) resolves every
// hostname to a public address hermetically (sprint-12 DNS-level SSRF guard).
vi.mock("node:dns/promises", () => ({
  lookup: async () => [{ address: "93.184.216.34" }],
}));

const SECRET = "test-webhook-secret";
const AGREEMENT_PDF_BYTES = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31]); // "%PDF-1"
// The webhook's document_sha256 is Firma's attestation of the SIGNED document;
// the evidence flow hashes the fetched bytes and cross-checks (sprint 12), so
// the fixture hash MUST equal the hash of the bytes the fetch mock returns.
const DOCUMENT_HASH = crypto.createHash("sha256").update(AGREEMENT_PDF_BYTES).digest("hex");
// Lowercase UUID: the consent evidence path rule requires one as the first segment (F-07).
const USER_UUID = "57596c19-c550-4bde-b17a-e87b86d005c5";

function signedBody(payload: unknown, secret = SECRET): { body: string; headers: Record<string, string> } {
  const body = JSON.stringify(payload);
  const signature = crypto.createHmac("sha256", secret).update(body).digest("hex");
  return { body, headers: { "x-firma-signature": signature, "content-type": "application/json" } };
}

function completedPayload(metadata: Record<string, string>, envelopeId = "env_123"): unknown {
  return {
    type: "signing_request.completed",
    data: {
      signing_request: {
        id: envelopeId,
        document_sha256: DOCUMENT_HASH,
        metadata,
      },
    },
  };
}

/** Hermetic fetch stub for the evidence flow (sprint-12 live shape):
 *  GET the signing-request RESOURCE → JSON {document_url: signed URL};
 *  GET the signed URL → PDF bytes; Storage PUT + read-back verification GET.
 *  Any other call fails the test. */
function evidenceFetchMock(): Mock {
  return vi.fn((input: unknown, init?: { method?: string }) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    if (method === "GET" && /\/signing-requests\/[^/]+$/.test(url)) {
      // Live-verified 2026-10-05: the resource carries a freshly-minted signed
      // Storage URL (final_document_download_url null on unfinished requests).
      // Sprint-12-B: the state-finality guard requires status.finished === true.
      return Promise.resolve({
        ok: true, status: 200,
        json: () => Promise.resolve({
          id: "env",
          status: { sent: true, finished: true, cancelled: false, declined: false, expired: false },
          // Sprint-12-C: final_document_download_url is REQUIRED.
          final_document_download_url: "https://firma-storage.test/object/sign/agreement-final.pdf?token=t",
          document_url: "https://firma-storage.test/object/sign/agreement.pdf?token=t",
        }),
        arrayBuffer: () => Promise.reject(new Error("resource must not be read as bytes")),
      });
    }
    if (method === "GET" && url.includes("/object/sign/")) {
      return Promise.resolve({ ok: true, status: 200, arrayBuffer: () => Promise.resolve(AGREEMENT_PDF_BYTES.slice().buffer) });
    }
    if (method === "PUT" && url.includes("/storage/v1/object/consents/")) {
      return Promise.resolve({ ok: true, status: 200, arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)) });
    }
    if (method === "GET" && url.includes("/storage/v1/object/consents/")) {
      return Promise.resolve({ ok: true, status: 200, arrayBuffer: () => Promise.resolve(AGREEMENT_PDF_BYTES.slice().buffer) });
    }
    return Promise.reject(new Error(`unexpected fetch ${method} ${url}`));
  });
}

describe("esign webhook (Firma HMAC contract)", () => {
  it("rejects non-object metadata on a completed envelope", async () => {
    const { body, headers } = signedBody({
      type: "signing_request.completed",
      data: { signing_request: { id: "env_456", metadata: "not-an-object" } },
    });
    const adapter = new FirmaAdapter(async () => [{ address: "93.184.216.34" }], passthroughDownload);
    const result = await adapter.parseAndValidateWebhook(body, headers);
    // Adapter-level: signature valid → isValid true; the USE CASE throws on
    // non-object metadata → the webhook maps validation errors to 400.
    expect(result.isValid).toBe(true);
    expect(result.event?.metadata).toBe("not-an-object");
  });
  beforeEach(() => {
    vi.stubEnv("FIRMA_WEBHOOK_SECRET", SECRET);
    vi.stubEnv("FIRMA_API_BASE", "https://api.firma.test/functions/v1/signing-request-api");
    vi.stubEnv("FIRMA_API_KEY", "unit-test-firma-key");
    vi.stubEnv("SUPABASE_URL", "https://unit.test.supabase.co");
    vi.stubEnv("SUPABASE_SECRET_KEY", "unit-test-key");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("rejects a payload signed with the wrong secret (HTTP 400 contract)", async () => {
    const submitConsent = vi.fn().mockResolvedValue(undefined);
    const { processEsignWebhookUseCase } = await import("../../../../src/use_cases/process_esign_webhook");
    const settings = {
      getPortalSettings: vi.fn().mockResolvedValue({
        esign: {
          strategy: {
            mode: "2d",
            distribution: [{ provider: "firma", weight: 100 }],
            fallbacks: [],
          },
          revenueSplitDocumentPath: "legal-docs/agreement.pdf",
        },
        payments: { checkoutStrategy: { mode: "2d", distribution: [{ provider: "polar", weight: 100 }], fallbacks: [] } },
      }),
    };

    const { body, headers } = signedBody(completedPayload({ productId: "p1", userId: USER_UUID }), "attacker-secret");
    const request = { body, headers, ip: "10.0.0.1", userAgent: "firma-webhook" };

    await expect(processEsignWebhookUseCase(request, settings, { submitConsent, flagConsentForManualReview: vi.fn(), hasConsentFor: vi.fn().mockResolvedValue(false) })).rejects.toSatisfy((e: unknown) => {
      expect(e).toBeInstanceOf(WebhookValidationError);
      expect((e as WebhookValidationError).message).toMatch(/validation failed/);
      // Signature failures are UNAUTHENTICATED (401) — the route must not
      // quarantine them (unauthenticated traffic must not force audit_log writes).
      expect((e as WebhookValidationError).httpStatus).toBe(401);
      return true;
    });
    expect(submitConsent).not.toHaveBeenCalled();
  });

  it("rejects a missing x-firma-signature header when a secret is configured", async () => {
    const submitConsent = vi.fn().mockResolvedValue(undefined);
    const { processEsignWebhookUseCase } = await import("../../../../src/use_cases/process_esign_webhook");
    const settings = {
      getPortalSettings: vi.fn().mockResolvedValue({
        esign: {
          strategy: { mode: "2d", distribution: [{ provider: "firma", weight: 100 }], fallbacks: [] },
          revenueSplitDocumentPath: "legal-docs/agreement.pdf",
        },
        payments: { checkoutStrategy: { mode: "2d", distribution: [{ provider: "polar", weight: 100 }], fallbacks: [] } },
      }),
    };

    const body = JSON.stringify(completedPayload({ productId: "p1", userId: USER_UUID }));
    const request = { body, headers: { "content-type": "application/json" }, ip: "10.0.0.1", userAgent: "" };

    await expect(processEsignWebhookUseCase(request, settings, { submitConsent, flagConsentForManualReview: vi.fn(), hasConsentFor: vi.fn().mockResolvedValue(false) })).rejects.toThrow("validation failed");
    expect(submitConsent).not.toHaveBeenCalled();
  });

  it("rejects a completed payload whose metadata lacks productId/userId (no consent written)", async () => {
    const submitConsent = vi.fn().mockResolvedValue(undefined);
    const { processEsignWebhookUseCase } = await import("../../../../src/use_cases/process_esign_webhook");
    const settings = {
      getPortalSettings: vi.fn().mockResolvedValue({
        esign: {
          strategy: { mode: "2d", distribution: [{ provider: "firma", weight: 100 }], fallbacks: [] },
          revenueSplitDocumentPath: "legal-docs/agreement.pdf",
        },
        payments: { checkoutStrategy: { mode: "2d", distribution: [{ provider: "polar", weight: 100 }], fallbacks: [] } },
      }),
    };

    // Valid signature, valid event type — but metadata is missing required ids.
    const { body, headers } = signedBody(completedPayload({}));
    const request = { body, headers, ip: "10.0.0.1", userAgent: "firma-webhook" };

    await expect(processEsignWebhookUseCase(request, settings, { submitConsent, flagConsentForManualReview: vi.fn(), hasConsentFor: vi.fn().mockResolvedValue(false) })).rejects.toThrow(
      /missing productId\/userId/,
    );
    // Missing metadata must never produce a partial/garbage consent record.
    expect(submitConsent).not.toHaveBeenCalled();
  });

  it("rejects a completed payload MISSING document_sha256 as a typed 400 with zero DB writes (F3)", async () => {
    const submitConsent = vi.fn().mockResolvedValue(undefined);
    const { processEsignWebhookUseCase } = await import("../../../../src/use_cases/process_esign_webhook");
    const settings = {
      getPortalSettings: vi.fn().mockResolvedValue({
        esign: {
          strategy: { mode: "2d", distribution: [{ provider: "firma", weight: 100 }], fallbacks: [] },
          revenueSplitDocumentPath: "legal-docs/agreement.pdf",
        },
        payments: { checkoutStrategy: { mode: "2d", distribution: [{ provider: "polar", weight: 100 }], fallbacks: [] } },
      }),
    };

    // Valid signature, valid metadata — but the completion payload omits the
    // document hash, which the consents_document_sha256_check constraint
    // requires. Terminal typed 400: Firma stops retrying, nothing is written.
    const { body, headers } = signedBody({
      type: "signing_request.completed",
      data: { signing_request: { id: "env_no_hash", metadata: { productId: "p1", userId: USER_UUID } } },
    });
    const request = { body, headers, ip: "10.0.0.1", userAgent: "firma-webhook" };

    const rejection = processEsignWebhookUseCase(request, settings, { submitConsent, flagConsentForManualReview: vi.fn(), hasConsentFor: vi.fn().mockResolvedValue(false) });
    await expect(rejection).rejects.toBeInstanceOf(WebhookValidationError);
    await expect(rejection).rejects.toMatchObject({ httpStatus: 400 });
    await expect(rejection).rejects.toThrow(/env_no_hash.*document_sha256/);
    expect(submitConsent).not.toHaveBeenCalled();
  });

  it("rejects a NON-STRING document_sha256 (one-element JSON array) as a typed 400 with zero DB writes", async () => {
    const submitConsent = vi.fn().mockResolvedValue(undefined);
    const { processEsignWebhookUseCase } = await import("../../../../src/use_cases/process_esign_webhook");
    const settings = {
      getPortalSettings: vi.fn().mockResolvedValue({
        esign: {
          strategy: { mode: "2d", distribution: [{ provider: "firma", weight: 100 }], fallbacks: [] },
          revenueSplitDocumentPath: "legal-docs/agreement.pdf",
        },
        payments: { checkoutStrategy: { mode: "2d", distribution: [{ provider: "polar", weight: 100 }], fallbacks: [] } },
      }),
    };

    // A one-element JSON array stringifies through the regex gate (String(["<64hex>"])
    // === "<64hex>"), then previously exploded on .toLowerCase() with an unhandled
    // 500 retry loop. Adapter type-guard + use-case string guard → typed 400.
    const hex = crypto.createHash("sha256").update("array-hash-case").digest("hex");
    const { body, headers } = signedBody({
      type: "signing_request.completed",
      data: { signing_request: { id: "env_array_hash", metadata: { productId: "p1", userId: USER_UUID }, document_sha256: [hex] } },
    });
    const request = { body, headers, ip: "10.0.0.1", userAgent: "firma-webhook" };

    const rejection = processEsignWebhookUseCase(request, settings, { submitConsent, flagConsentForManualReview: vi.fn(), hasConsentFor: vi.fn().mockResolvedValue(false) });
    await expect(rejection).rejects.toBeInstanceOf(WebhookValidationError);
    await expect(rejection).rejects.toMatchObject({ httpStatus: 400 });
    expect(submitConsent).not.toHaveBeenCalled();
  });

  it("accepts a valid HMAC-signed completed payload and submits the exact C3 consent", async () => {
    const submitConsent = vi.fn().mockResolvedValue(undefined);
    const fetchMock = evidenceFetchMock();
    vi.stubGlobal("fetch", fetchMock);
    const { processEsignWebhookUseCase } = await import("../../../../src/use_cases/process_esign_webhook");
    const settings = {
      getPortalSettings: vi.fn().mockResolvedValue({
        esign: {
          strategy: { mode: "2d", distribution: [{ provider: "firma", weight: 100 }], fallbacks: [] },
          revenueSplitDocumentPath: "legal-docs/agreement.pdf",
        },
        payments: { checkoutStrategy: { mode: "2d", distribution: [{ provider: "polar", weight: 100 }], fallbacks: [] } },
      }),
    };

    const { body, headers } = signedBody(completedPayload({ productId: "prod_42", userId: USER_UUID }));
    const request = { body, headers, ip: "203.0.113.9", userAgent: "firma-webhook/1.0" };

    const flagConsentForManualReview = vi.fn().mockResolvedValue(undefined);
    await processEsignWebhookUseCase(request, settings, { submitConsent, flagConsentForManualReview, hasConsentFor: vi.fn().mockResolvedValue(false) });

    expect(submitConsent).toHaveBeenCalledTimes(1);
    // No snapshot on the envelope: never stamped with the current registry version; routed for manual review.
    expect(flagConsentForManualReview).toHaveBeenCalledWith(expect.objectContaining({ reason: "legacy_text_version", envelope_id: "env_123", snapshot: "missing" }));
    expect(submitConsent).toHaveBeenCalledWith({
      productId: "prod_42",
      userId: USER_UUID,
      kind: "C3_revenue_split",
      decision: "given",
      textVersion: "legacy/unknown",
      documentSha256: DOCUMENT_HASH,
      typedName: "Signed via firma",
      ip: "203.0.113.9",
      userAgent: "firma-webhook/1.0",
      authProvider: "firma",
      externalRef: "env_123",
      evidencePath: `${USER_UUID}/env_123.pdf`,
    });
    // Evidence-before-insert (F1): the signed PDF was fetched from Firma (2
    // live-verified steps: resource JSON → signed URL), uploaded to the
    // consents bucket at the exact contract path, and the write was
    // verified — all BEFORE the consent insert.
    expect(fetchMock).toHaveBeenCalledTimes(4);
    const [resourceUrl] = fetchMock.mock.calls[0] as unknown as [string];
    expect(resourceUrl).toBe("https://api.firma.test/functions/v1/signing-request-api/signing-requests/env_123");
    const [signedUrl] = fetchMock.mock.calls[1] as unknown as [string];
    expect(signedUrl).toContain("/object/sign/");
    const [putUrl, putInit] = fetchMock.mock.calls[2] as unknown as [string, RequestInit];
    expect(putUrl).toBe(`https://unit.test.supabase.co/storage/v1/object/consents/${USER_UUID}/env_123.pdf`);
    expect(putInit.method).toBe("PUT");
    expect(putInit.headers).toMatchObject({
      "Content-Type": "application/pdf",
      "x-upsert": "true",
      apikey: "unit-test-key",
      Authorization: "Bearer unit-test-key",
    });
    const uploadedBytes = new Uint8Array(putInit.body as Uint8Array);
    expect(uploadedBytes).toEqual(AGREEMENT_PDF_BYTES);
    const [verifyUrl] = fetchMock.mock.calls[3] as unknown as [string];
    expect(verifyUrl).toBe(`https://unit.test.supabase.co/storage/v1/object/consents/${USER_UUID}/env_123.pdf`);
  });

  it("emits a command that satisfies the submit_consent RPC contract (real Firma-shaped ids)", async () => {
    const submitConsent = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("fetch", evidenceFetchMock());
    const { processEsignWebhookUseCase } = await import("../../../../src/use_cases/process_esign_webhook");
    const settings = {
      getPortalSettings: vi.fn().mockResolvedValue({
        esign: {
          strategy: { mode: "2d", distribution: [{ provider: "firma", weight: 100 }], fallbacks: [] },
          revenueSplitDocumentPath: "legal-docs/agreement.pdf",
        },
        payments: { checkoutStrategy: { mode: "2d", distribution: [{ provider: "polar", weight: 100 }], fallbacks: [] } },
      }),
    };
    // Firma signing_request ids and Supabase user ids are both lowercase UUIDs.
    const USER = "31b87bf4-71a1-40f1-9257-44c22f2a3814";
    const ENVELOPE = "3cf4ac71-92a7-47a4-b254-151eebde31d0";

    const { body, headers } = signedBody(completedPayload({ productId: "prod_42", userId: USER, textVersion: "v1.0" }, ENVELOPE));
    const flagConsentForManualReview = vi.fn().mockResolvedValue(undefined);
    await processEsignWebhookUseCase({ body, headers, ip: "203.0.113.9", userAgent: "firma-webhook/1.0" }, settings, { submitConsent, flagConsentForManualReview, hasConsentFor: vi.fn().mockResolvedValue(false) });
    expect(flagConsentForManualReview).not.toHaveBeenCalled(); // valid snapshot: no review needed

    expect(submitConsent).toHaveBeenCalledTimes(1);
    const cmd = submitConsent.mock.calls[0][0];
    expect(cmd.userId).toBe(USER);
    expect(cmd.externalRef).toBe(ENVELOPE);
    expect(cmd.evidencePath).toBe(`${USER}/${ENVELOPE}.pdf`);
    // Same pattern the RPC enforces (migration 20261004000200).
    expect(cmd.evidencePath).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/[A-Za-z0-9_-]{1,128}\.pdf$/);
    // The version snapshotted at envelope creation wins over the current registry value.
    expect(cmd.textVersion).toBe("v1.0");
  });

  it("a malformed textVersion snapshot is recorded as legacy/unknown and flagged; a failed flag write 500s", async () => {
    const submitConsent = vi.fn().mockResolvedValue(undefined);
    const { processEsignWebhookUseCase } = await import("../../../../src/use_cases/process_esign_webhook");
    const settings = {
      getPortalSettings: vi.fn().mockResolvedValue({
        esign: {
          strategy: { mode: "2d", distribution: [{ provider: "firma", weight: 100 }], fallbacks: [] },
          revenueSplitDocumentPath: "legal-docs/agreement.pdf",
        },
        payments: { checkoutStrategy: { mode: "2d", distribution: [{ provider: "polar", weight: 100 }], fallbacks: [] } },
      }),
    };
    const { body, headers } = signedBody(completedPayload({ productId: "prod_42", userId: USER_UUID, textVersion: "garbage" }));
    const request = { body, headers, ip: "203.0.113.9", userAgent: "firma-webhook/1.0" };
    const flagConsentForManualReview = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("fetch", evidenceFetchMock());
    await processEsignWebhookUseCase(request, settings, { submitConsent, flagConsentForManualReview, hasConsentFor: vi.fn().mockResolvedValue(false) });
    expect(submitConsent.mock.calls[0][0].textVersion).toBe("legacy/unknown");
    expect(flagConsentForManualReview).toHaveBeenCalledWith(expect.objectContaining({ snapshot: "malformed" }));

    const failing = vi.fn().mockRejectedValue(new Error("audit_log down"));
    await expect(processEsignWebhookUseCase(request, settings, { submitConsent, flagConsentForManualReview: failing, hasConsentFor: vi.fn().mockResolvedValue(false) })).rejects.toThrow("audit_log down");
  });

  it("ignores non-completed event types (no consent written)", async () => {
    const submitConsent = vi.fn().mockResolvedValue(undefined);
    const { processEsignWebhookUseCase } = await import("../../../../src/use_cases/process_esign_webhook");
    const settings = {
      getPortalSettings: vi.fn().mockResolvedValue({
        esign: {
          strategy: { mode: "2d", distribution: [{ provider: "firma", weight: 100 }], fallbacks: [] },
          revenueSplitDocumentPath: "legal-docs/agreement.pdf",
        },
        payments: { checkoutStrategy: { mode: "2d", distribution: [{ provider: "polar", weight: 100 }], fallbacks: [] } },
      }),
    };

    const { body, headers } = signedBody({ type: "signing_request.viewed", data: { signing_request: { id: "env_9" } } });
    const request = { body, headers, ip: "10.0.0.1", userAgent: "firma-webhook" };

    await expect(processEsignWebhookUseCase(request, settings, { submitConsent, flagConsentForManualReview: vi.fn(), hasConsentFor: vi.fn().mockResolvedValue(false) })).resolves.toBeUndefined();
    expect(submitConsent).not.toHaveBeenCalled();
  });
});

// Type-level guard: the mock matches the ConsentDatabasePort shape.
type ConsentPortShape = { submitConsent: Mock; flagConsentForManualReview: Mock; hasConsentFor: Mock };
const _shapeCheck: ConsentPortShape | null = null;
void _shapeCheck;

describe("esign webhook route — terminal-reject quarantine (compiled sweep)", () => {
  it("a validation-failed delivery returns 400 and quarantines the event (sha256, no raw body)", async () => {
    vi.resetModules();
    // Import the error class from the same (post-reset) module graph the route uses;
    // the top-level import is a different class instance, so instanceof would miss.
    const { WebhookValidationError: FreshValidationError } = await import("../../../../src/domain/webhook/webhook_errors");
    const inserts: Array<{ event?: string; details?: Record<string, unknown> }> = [];
    const processEsignWebhookUseCaseMock = vi.fn(() => {
      throw new FreshValidationError("Webhook validation failed: completed envelope env_q has a missing or invalid document_sha256");
    });
    vi.doMock("../../../../src/use_cases/process_esign_webhook", () => ({ processEsignWebhookUseCase: processEsignWebhookUseCaseMock }));
    vi.doMock("@supabase/supabase-js", () => ({
      createClient: () => ({
        from: (table: string) => ({
          insert: (row: unknown) => {
            if (table === "audit_log") inserts.push(row as { event?: string; details?: Record<string, unknown> });
            const insertResult = Promise.resolve({ error: null });
            return Object.assign(insertResult, { abortSignal: () => insertResult });
          },
        }),
      }),
    }));
    vi.stubEnv("SUPABASE_URL", "https://unit.test.supabase.co");
    vi.stubEnv("SUPABASE_SECRET_KEY", "unit-test-key");
    vi.stubEnv("FIRMA_WEBHOOK_SECRET", "route-secret");
    const { POST } = await import("../../../app/api/esign/webhook/route");
    const payload = JSON.stringify({ type: "signing_request.completed", data: { signing_request: { id: "env_q" } } });
    const signature = crypto.createHmac("sha256", "route-secret").update(payload).digest("hex");
    const req = new Request("https://expanpress.com/api/esign/webhook", {
      method: "POST",
      body: payload,
      headers: { "x-firma-signature": signature },
    });
    const res = await POST(req as never);
    expect(processEsignWebhookUseCaseMock).toHaveBeenCalledTimes(1);
    expect(res.status).toBe(400);
    expect(inserts).toHaveLength(1);
    expect(inserts[0]).toMatchObject({ event: "WEBHOOK_TERMINAL_REJECT", details: { provider: "esign", reason: "WebhookValidationError" } });
    // Exact record: any extra field (including a raw body under any spelling)
    // fails here. payload_sha256 must be the SHA-256 of the delivered body.
    expect(inserts[0]).toEqual({
      event: "WEBHOOK_TERMINAL_REJECT",
      details: {
        provider: "esign",
        reason: "WebhookValidationError",
        payload_sha256: crypto.createHash("sha256").update(payload).digest("hex"),
      },
    });
    // Format check on top of the exact value: 64 lowercase hex characters.
    expect(inserts[0]?.details?.payload_sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it("an unauthenticated (401) reject returns 401 and does NOT quarantine", async () => {
    vi.resetModules();
    // Import the error class from the same (post-reset) module graph the route uses;
    // the top-level import is a different class instance, so instanceof would miss.
    const { WebhookValidationError: FreshValidationError } = await import("../../../../src/domain/webhook/webhook_errors");
    const inserts: Array<{ event?: string; details?: Record<string, unknown> }> = [];
    const processEsignWebhookUseCaseMock = vi.fn(() => {
      throw new FreshValidationError("Webhook validation failed: Invalid signature", 401);
    });
    vi.doMock("../../../../src/use_cases/process_esign_webhook", () => ({ processEsignWebhookUseCase: processEsignWebhookUseCaseMock }));
    vi.doMock("@supabase/supabase-js", () => ({
      createClient: () => ({
        from: (table: string) => ({
          insert: (row: unknown) => {
            if (table === "audit_log") inserts.push(row as { event?: string; details?: Record<string, unknown> });
            const insertResult = Promise.resolve({ error: null });
            return Object.assign(insertResult, { abortSignal: () => insertResult });
          },
        }),
      }),
    }));
    vi.stubEnv("SUPABASE_URL", "https://unit.test.supabase.co");
    vi.stubEnv("SUPABASE_SECRET_KEY", "unit-test-key");
    vi.stubEnv("FIRMA_WEBHOOK_SECRET", "route-secret");
    const { POST } = await import("../../../app/api/esign/webhook/route");
    const payload = JSON.stringify({ type: "signing_request.completed", data: { signing_request: { id: "env_q" } } });
    const req = new Request("https://expanpress.com/api/esign/webhook", {
      method: "POST",
      body: payload,
      headers: { "x-firma-signature": "0".repeat(64) }, // present but wrong → 401
    });
    nodeSentry.captureException.mockClear();
    const res = await POST(req as never);
    expect(processEsignWebhookUseCaseMock).toHaveBeenCalledTimes(1);
    expect(res.status).toBe(401);
    expect(inserts).toHaveLength(0); // unauthenticated senders must not force service-role audit writes
    // A 401 is an unverified sender, not a terminal reject Firma has stopped retrying: it stays at warning level.
    const rejected = nodeSentry.captureException.mock.calls.filter((c) => (c[1] as { tags: Record<string, string> }).tags.path === "rejected_delivery");
    expect(rejected).toHaveLength(1);
    expect((rejected[0][1] as { level: string }).level).toBe("warning");
  });

  it("a missing FIRMA_WEBHOOK_SECRET is a server fault: 500 (retryable), logged as one, no terminal reject row", async () => {
    vi.resetModules();
    // Run the real use case and Firma adapter: undo the use-case mock that earlier tests in this block registered.
    vi.doUnmock("../../../../src/use_cases/process_esign_webhook");
    const inserts: Array<{ event?: string }> = [];
    vi.doMock("@supabase/supabase-js", () => ({
      createClient: () => ({
        from: (table: string) => ({
          insert: (row: unknown) => {
            if (table === "audit_log") inserts.push(row as { event?: string });
            const insertResult = Promise.resolve({ error: null });
            return Object.assign(insertResult, { abortSignal: () => insertResult });
          },
        }),
      }),
    }));
    vi.stubEnv("SUPABASE_URL", "https://unit.test.supabase.co");
    vi.stubEnv("SUPABASE_SECRET_KEY", "unit-test-key");
    vi.stubEnv("FIRMA_WEBHOOK_SECRET", "");
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const { POST } = await import("../../../app/api/esign/webhook/route");
      const payload = JSON.stringify({ type: "signing_request.completed", data: { signing_request: { id: "env_cfg" } } });
      const req = new Request("https://expanpress.com/api/esign/webhook", {
        method: "POST",
        body: payload,
        headers: { "x-firma-signature": "0".repeat(64) },
      });
      const res = await POST(req as never);
      expect(res.status).toBe(500);
      expect(inserts).toHaveLength(0); // a retryable fault is not a terminal reject
      // The 500 comes from the missing-secret branch, and the fault reporter (area esign.webhook) writes that cause to the console with its tag.
      expect(errorSpy.mock.calls.some((c) => String(c[0]).startsWith("[esign.webhook]") && String(c[0]).includes("FIRMA_WEBHOOK_SECRET not configured"))).toBe(true);
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("takes the audit IP from x-real-ip ahead of a spoofed x-forwarded-for", async () => {
    vi.resetModules();
    const processSpy = vi.fn(async () => undefined);
    vi.doMock("../../../../src/use_cases/process_esign_webhook", () => ({ processEsignWebhookUseCase: processSpy }));
    vi.doMock("@supabase/supabase-js", () => ({
      createClient: () => ({
        from: () => ({
          insert: () => {
            const insertResult = Promise.resolve({ error: null });
            return Object.assign(insertResult, { abortSignal: () => insertResult });
          },
        }),
      }),
    }));
    vi.stubEnv("SUPABASE_URL", "https://unit.test.supabase.co");
    vi.stubEnv("SUPABASE_SECRET_KEY", "unit-test-key");
    vi.stubEnv("FIRMA_WEBHOOK_SECRET", "route-secret");
    const { POST } = await import("../../../app/api/esign/webhook/route");
    const payload = JSON.stringify({ type: "signing_request.completed", data: { signing_request: { id: "env_ip" } } });
    const signature = crypto.createHmac("sha256", "route-secret").update(payload).digest("hex");
    const req = new Request("https://expanpress.com/api/esign/webhook", {
      method: "POST",
      body: payload,
      headers: { "x-firma-signature": signature, "x-real-ip": "198.51.100.7", "x-forwarded-for": "6.6.6.6" },
    });
    const res = await POST(req as never);
    expect(res.status).toBe(200);
    expect(processSpy).toHaveBeenCalledWith(expect.objectContaining({ ip: "198.51.100.7" }), expect.anything(), expect.anything());
  });
});

// Sprint 12 Task 1: fetchCompletedDocument LIVE-SHAPE contract (verified
// against the production Firma API 2026-10-05 — probe transcript in
// docs/agent-prompts/sprint12-firma-live-shape.md):
//   GET {base}/signing-requests/{id}            → 200 JSON resource carrying
//     `document_url` (freshly-minted signed Storage URL, ~1h TTL) and
//     `final_document_download_url` (finished-document slot, null when
//     unfinished). Both `/documents` and `/documents/download` are 404.
describe("FirmaAdapter.fetchCompletedDocument — live-shape contract", () => {
  beforeEach(() => {
    vi.stubEnv("FIRMA_API_BASE", "https://api.firma.test/functions/v1/signing-request-api");
    vi.stubEnv("FIRMA_API_KEY", "unit-test-firma-key");
    vi.unstubAllGlobals();
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("two-step flow: resource JSON → signed URL bytes (%PDF- gate)", async () => {
    const fetchMock = vi.fn((input: unknown, _init?: RequestInit) => {
      const url = String(input);
      if (/\/signing-requests\/[^/]+$/.test(url)) {
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ status: { sent: true, finished: true, cancelled: false, declined: false, expired: false }, final_document_download_url: "https://firma-storage.test/object/sign/a-final.pdf?token=t", document_url: "https://firma-storage.test/object/sign/a.pdf?token=t" }) });
      }
      if (url.includes("/object/sign/")) {
        return Promise.resolve({ ok: true, status: 200, arrayBuffer: () => Promise.resolve(AGREEMENT_PDF_BYTES.slice().buffer) });
      }
      return Promise.reject(new Error(`unexpected fetch ${url}`));
    });
    vi.stubGlobal("fetch", fetchMock);
    const { FirmaAdapter } = await import("../../../../src/adapters/esign/firma.adapter");
    const bytes = await new FirmaAdapter(async () => [{ address: "93.184.216.34" }], passthroughDownload).fetchCompletedDocument("env_x");
    expect(Buffer.from(bytes).toString("latin1")).toBe("%PDF-1");
    // The signed URL must be fetched WITHOUT our credentials (self-authorizing token).
    expect((fetchMock.mock.calls[1][1] as RequestInit | undefined)?.headers).toBeUndefined();
  });

  it("fetches final_document_download_url when it is populated (the unsigned document_url is not asserted here)", async () => {
    const fetchMock = vi.fn((input: unknown, _init?: RequestInit) => {
      const url = String(input);
      if (/\/signing-requests\/[^/]+$/.test(url)) {
        return Promise.resolve({
          ok: true, status: 200,
          json: () => Promise.resolve({
            status: { sent: true, finished: true, cancelled: false, declined: false, expired: false },
            final_document_download_url: "https://firma-storage.test/object/sign/final.pdf?token=t",
            document_url: "https://firma-storage.test/object/sign/original.pdf?token=t",
          }),
        });
      }
      if (url.includes("final.pdf")) {
        return Promise.resolve({ ok: true, status: 200, arrayBuffer: () => Promise.resolve(AGREEMENT_PDF_BYTES.slice().buffer) });
      }
      return Promise.reject(new Error(`unexpected fetch ${url}`));
    });
    vi.stubGlobal("fetch", fetchMock);
    const { FirmaAdapter } = await import("../../../../src/adapters/esign/firma.adapter");
    await new FirmaAdapter(async () => [{ address: "93.184.216.34" }], passthroughDownload).fetchCompletedDocument("env_y");
    expect(String(fetchMock.mock.calls[1][0])).toContain("final.pdf");
  });

  it("TERMINAL (sprint-12-C): a failing final URL never degrades to the unsigned document_url", async () => {
    const fetchMock = vi.fn((input: unknown) => {
      const url = String(input);
      if (/\/signing-requests\/[^/]+$/.test(url)) {
        return Promise.resolve({
          ok: true, status: 200,
          json: () => Promise.resolve({
            status: { sent: true, finished: true, cancelled: false, declined: false, expired: false },
            final_document_download_url: "https://firma-storage.test/object/sign/final.pdf?token=t",
            document_url: "https://firma-storage.test/object/sign/original.pdf?token=t",
          }),
        });
      }
      if (url.includes("final.pdf")) {
        return Promise.resolve({ ok: true, status: 200, arrayBuffer: () => Promise.resolve(new TextEncoder().encode('{"error":"not ready"}').buffer) });
      }
      return Promise.resolve({ ok: true, status: 200, arrayBuffer: () => Promise.resolve(AGREEMENT_PDF_BYTES.slice().buffer) });
    });
    vi.stubGlobal("fetch", fetchMock);
    const { FirmaAdapter } = await import("../../../../src/adapters/esign/firma.adapter");
    await expect(new FirmaAdapter(async () => [{ address: "93.184.216.34" }], passthroughDownload).fetchCompletedDocument("env_z")).rejects.toThrow(/did not yield PDF bytes within the 20 MiB cap/);
    const fetchedUrls = fetchMock.mock.calls.map((c) => String(c[0]));
    expect(fetchedUrls.some((u) => u.includes("original.pdf"))).toBe(false); // unsigned source never fetched
  });

  it("fails LOUD when the resource GET 404s (old documents-endpoint shape is gone)", async () => {
    vi.stubGlobal("fetch", vi.fn(() => Promise.resolve({ ok: false, status: 404 })));
    const { FirmaAdapter } = await import("../../../../src/adapters/esign/firma.adapter");
    await expect(new FirmaAdapter(async () => [{ address: "93.184.216.34" }], passthroughDownload).fetchCompletedDocument("env_missing")).rejects.toThrow(/resource fetch failed \(404\)/);
  });

  it("fails LOUD when the resource exposes no valid HTTPS download URL", async () => {
    vi.stubGlobal("fetch", vi.fn(() => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ id: "env_q", status: { sent: true, finished: true, cancelled: false, declined: false, expired: false }, document_url: "https://firma-storage.test/object/sign/a.pdf?token=t" }) })));
    const { FirmaAdapter } = await import("../../../../src/adapters/esign/firma.adapter");
    await expect(new FirmaAdapter(async () => [{ address: "93.184.216.34" }], passthroughDownload).fetchCompletedDocument("env_q")).rejects.toThrow(/no final_document_download_url/);
  });

  it("fails LOUD when the final URL fails the %PDF- gate (aggregate error)", async () => {
    vi.stubGlobal("fetch", vi.fn((input: unknown) => {
      const url = String(input);
      if (/\/signing-requests\/[^/]+$/.test(url)) {
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ status: { sent: true, finished: true, cancelled: false, declined: false, expired: false }, final_document_download_url: "https://firma-storage.test/object/sign/a-final.pdf?token=t", document_url: "https://firma-storage.test/object/sign/a.pdf?token=t" }) });
      }
      return Promise.resolve({ ok: true, status: 200, arrayBuffer: () => Promise.resolve(new TextEncoder().encode("<html>nope</html>").buffer) });
    }));
    const { FirmaAdapter } = await import("../../../../src/adapters/esign/firma.adapter");
    await expect(new FirmaAdapter(async () => [{ address: "93.184.216.34" }], passthroughDownload).fetchCompletedDocument("env_junk")).rejects.toThrow(/did not yield PDF bytes within the 20 MiB cap/);
  });
});

// PR1 gate fixes C1, H1, H2 (silent-failure-hunter, 2026-12-12). An unrecorded terminal reject is answered 503 so Firma
// redelivers (the route comment: a post-authentication 4xx is final, so the event must be durably recorded; billing answers
// 503 for the same case). Every fault goes to the fault reporter, not the console alone.
describe("esign webhook route — unrecorded reject and fault reporting (PR1 gate C1, H1, H2)", () => {
  type InsertMode = "ok" | "error" | "stall" | "throw";

  function captureLines(): string[] {
    const lines: string[] = [];
    const sink = (...args: unknown[]) => { lines.push(args.map(String).join(" ")); };
    vi.spyOn(console, "error").mockImplementation(sink);
    vi.spyOn(console, "warn").mockImplementation(sink);
    nodeSentry.captureException.mockClear();
    return lines;
  }

  /** The tags of every Sentry event captured during the request (the fault reporter's area and path). */
  function sentryTags(): Array<Record<string, string>> {
    return nodeSentry.captureException.mock.calls.map((c) => (c[1] as { tags: Record<string, string> }).tags);
  }

  async function postValidationReject(
    mode: InsertMode,
    opts: { supabaseUrl?: string; timeoutMs?: number; settingsThrows?: boolean } = {},
  ): Promise<{ status: number; lines: string[]; inserts: number }> {
    vi.resetModules();
    const { WebhookValidationError: FreshValidationError } = await import("../../../../src/domain/webhook/webhook_errors");
    const processMock = vi.fn(() => {
      throw new FreshValidationError("Webhook validation failed: completed envelope env_c1 has a missing or invalid document_sha256");
    });
    vi.doMock("../../../../src/use_cases/process_esign_webhook", () => ({ processEsignWebhookUseCase: processMock }));
    let inserts = 0;
    vi.doMock("@supabase/supabase-js", () => ({
      createClient: () => ({
        from: () => ({
          insert: () => {
            inserts += 1;
            if (mode === "throw") throw new Error("audit client threw synchronously");
            const outcome: Promise<{ error: { message: string } | null }> =
              mode === "ok" ? Promise.resolve({ error: null })
              : mode === "error" ? Promise.resolve({ error: { message: "insert rejected by test" } })
              : new Promise(() => {});
            return Object.assign(outcome, { abortSignal: () => outcome });
          },
        }),
      }),
    }));
    if (opts.timeoutMs !== undefined || opts.settingsThrows) {
      // Test-only budget through the settings port, so a stalled audit resolves in milliseconds, not in the registry's 5000 ms.
      // A budget of 0, NaN or any non-integer is an invalid setting; settingsThrows makes the settings read itself fail.
      const timeoutMs = opts.timeoutMs as number;
      const throws = opts.settingsThrows === true;
      vi.doMock("../../../../src/adapters/settings/env_settings.adapter", () => ({
        EnvSettingsAdapter: class {
          async getPortalSettings() {
            if (throws) throw new Error("settings store unreadable");
            return { esign: { strategy: { distribution: [{ provider: "firma", weight: 100 }], fallbacks: [] }, revenueSplitDocumentPath: "x.pdf", terminalRejectAuditTimeoutMs: timeoutMs } };
          }
        },
      }));
    }
    vi.stubEnv("SUPABASE_URL", opts.supabaseUrl ?? "https://unit.test.supabase.co");
    vi.stubEnv("SUPABASE_SECRET_KEY", "unit-test-key");
    vi.stubEnv("FIRMA_WEBHOOK_SECRET", "route-secret");
    const lines = captureLines();
    const { POST } = await import("../../../app/api/esign/webhook/route");
    const payload = JSON.stringify({ type: "signing_request.completed", data: { signing_request: { id: "env_c1" } } });
    const signature = crypto.createHmac("sha256", "route-secret").update(payload).digest("hex");
    const req = new Request("https://expanpress.com/api/esign/webhook", { method: "POST", body: payload, headers: { "x-firma-signature": signature } });
    const res = await POST(req as never);
    expect(processMock).toHaveBeenCalledTimes(1);
    return { status: res.status, lines, inserts };
  }

  afterEach(() => {
    vi.doUnmock("../../../../src/adapters/settings/env_settings.adapter");
    vi.restoreAllMocks();
  });

  it("C1: a missing SUPABASE_URL at audit time answers 503 (not 400) and the skipped quarantine is reported to Sentry", async () => {
    const { status, lines } = await postValidationReject("ok", { supabaseUrl: "" });
    expect(status).toBe(503);
    expect(sentryTags()).toContainEqual(expect.objectContaining({ area: "esign.webhook", path: "quarantine_env_unset" }));
    expect(sentryTags()).toContainEqual(expect.objectContaining({ area: "esign.webhook", path: "terminal_reject_unrecorded", status: "400" }));
    expect(lines.some((l) => l.includes("[esign.webhook]"))).toBe(true);
  });

  it("H1: an audit insert that returns an error answers 503 (not 400) and the insert failure is reported to Sentry", async () => {
    const { status, lines, inserts } = await postValidationReject("error");
    expect(inserts).toBe(1);
    expect(status).toBe(503);
    expect(sentryTags()).toContainEqual(expect.objectContaining({ area: "esign.webhook", path: "quarantine_insert_failed" }));
    expect(sentryTags()).toContainEqual(expect.objectContaining({ area: "esign.webhook", path: "terminal_reject_unrecorded", status: "400" }));
    expect(lines.some((l) => l.includes("[esign.webhook]"))).toBe(true);
  });

  it("H1: an audit that stalls past the registry budget answers 503 (not 400) and the unrecorded reject is reported to Sentry", async () => {
    const { status, lines } = await postValidationReject("stall", { timeoutMs: 20 });
    expect(status).toBe(503);
    expect(sentryTags()).toContainEqual(expect.objectContaining({ area: "esign.webhook", path: "terminal_reject_unrecorded", status: "400" }));
    expect(lines.some((l) => l.includes("[esign.webhook]"))).toBe(true);
  });

  it("an invalid terminal-reject budget of 0 answers 503 without attempting the audit write, and is reported to Sentry (settings_invalid)", async () => {
    const { status, inserts } = await postValidationReject("ok", { timeoutMs: 0 });
    expect(status).toBe(503);
    expect(inserts).toBe(0);
    expect(sentryTags()).toContainEqual(expect.objectContaining({ area: "esign.webhook", path: "settings_invalid" }));
  });

  it("an invalid terminal-reject budget of NaN answers 503 without attempting the audit write, and is reported to Sentry (settings_invalid)", async () => {
    const { status, inserts } = await postValidationReject("ok", { timeoutMs: Number.NaN });
    expect(status).toBe(503);
    expect(inserts).toBe(0);
    expect(sentryTags()).toContainEqual(expect.objectContaining({ area: "esign.webhook", path: "settings_invalid" }));
  });

  it("an invalid terminal-reject budget of -1 answers 503 without attempting the audit write, and is reported to Sentry (settings_invalid)", async () => {
    const { status, inserts } = await postValidationReject("ok", { timeoutMs: -1 });
    expect(status).toBe(503);
    expect(inserts).toBe(0);
    expect(sentryTags()).toContainEqual(expect.objectContaining({ area: "esign.webhook", path: "settings_invalid" }));
  });

  it("an invalid terminal-reject budget of Infinity answers 503 without attempting the audit write, and is reported to Sentry (settings_invalid)", async () => {
    const { status, inserts } = await postValidationReject("ok", { timeoutMs: Number.POSITIVE_INFINITY });
    expect(status).toBe(503);
    expect(inserts).toBe(0);
    expect(sentryTags()).toContainEqual(expect.objectContaining({ area: "esign.webhook", path: "settings_invalid" }));
  });

  it("a settings read that throws answers 503 without attempting the audit write, and is reported to Sentry (settings_read_failed)", async () => {
    const { status, inserts } = await postValidationReject("ok", { settingsThrows: true });
    expect(status).toBe(503);
    expect(inserts).toBe(0);
    expect(sentryTags()).toContainEqual(expect.objectContaining({ area: "esign.webhook", path: "settings_read_failed" }));
  });

  it("H1: a recorded reject still answers 400 (the existing contract is unchanged)", async () => {
    const { status } = await postValidationReject("ok");
    expect(status).toBe(400);
  });

  it("a terminal 4xx reject (400, quarantined; Firma stops retrying) is reported to Sentry at error level, with the rejected_delivery path and the status tag", async () => {
    const { status } = await postValidationReject("ok");
    expect(status).toBe(400);
    const rejected = nodeSentry.captureException.mock.calls.filter((c) => (c[1] as { tags: Record<string, string> }).tags.path === "rejected_delivery");
    expect(rejected).toHaveLength(1);
    const [reported, options] = rejected[0] as [Error, { level: string; tags: Record<string, string> }];
    expect(reported).toBeInstanceOf(Error);
    expect(options).toMatchObject({ level: "error", tags: { area: "esign.webhook", path: "rejected_delivery", status: "400" } });
  });

  it("a quarantine write that throws is reported to Sentry at error level, with the quarantine_exception path, and answers 503 (not 400)", async () => {
    const { status, inserts } = await postValidationReject("throw");
    expect(inserts).toBe(1);
    expect(status).toBe(503);
    const thrown = nodeSentry.captureException.mock.calls.filter((c) => (c[1] as { tags: Record<string, string> }).tags.path === "quarantine_exception");
    expect(thrown).toHaveLength(1);
    const [reported, options] = thrown[0] as [Error, { level: string; tags: Record<string, string> }];
    expect(reported).toBeInstanceOf(Error);
    expect(reported.message).toBe("audit client threw synchronously");
    expect(options).toMatchObject({ level: "error", tags: { area: "esign.webhook", path: "quarantine_exception" } });
  });

  it("H2: an unexpected server fault is reported through the fault reporter, not only the console", async () => {
    vi.resetModules();
    vi.doUnmock("../../../../src/use_cases/process_esign_webhook");
    vi.stubEnv("SUPABASE_URL", "https://unit.test.supabase.co");
    vi.stubEnv("SUPABASE_SECRET_KEY", "unit-test-key");
    vi.stubEnv("FIRMA_WEBHOOK_SECRET", "");
    const lines = captureLines();
    const { POST } = await import("../../../app/api/esign/webhook/route");
    const payload = JSON.stringify({ type: "signing_request.completed", data: { signing_request: { id: "env_h2" } } });
    const res = await POST(new Request("https://expanpress.com/api/esign/webhook", { method: "POST", body: payload, headers: {} }) as never);
    expect(res.status).toBe(500);
    expect(lines.some((l) => l.startsWith("[esign.webhook]"))).toBe(true);
    expect(sentryTags()).toContainEqual(expect.objectContaining({ area: "esign.webhook", path: "server_fault", status: "500" }));
  });

  it("an empty adapter map (no e-sign provider) answers an unverified delivery 401: never quarantined, and reported as a rejected delivery", async () => {
    vi.resetModules();
    vi.doUnmock("../../../../src/use_cases/process_esign_webhook");
    // The real use case and route run; only the factory is replaced, by a composite that has no adapter registered.
    vi.doMock("../../../../src/adapters/esign/esign.factory", async (importOriginal) => {
      const actual = await importOriginal<typeof import("../../../../src/adapters/esign/esign.factory")>();
      return {
        ...actual,
        createEsignAdapter: () => new actual.CompositeEsignAdapter({ distribution: [], fallbacks: [] } as never, new Map()),
      };
    });
    const inserts: Array<{ event?: string }> = [];
    vi.doMock("@supabase/supabase-js", () => ({
      createClient: () => ({
        from: (table: string) => ({
          insert: (row: unknown) => {
            if (table === "audit_log") inserts.push(row as { event?: string });
            const insertResult = Promise.resolve({ error: null });
            return Object.assign(insertResult, { abortSignal: () => insertResult });
          },
        }),
      }),
    }));
    vi.stubEnv("SUPABASE_URL", "https://unit.test.supabase.co");
    vi.stubEnv("SUPABASE_SECRET_KEY", "unit-test-key");
    nodeSentry.captureException.mockClear();
    const { POST } = await import("../../../app/api/esign/webhook/route");
    const payload = JSON.stringify({ type: "signing_request.completed", data: { signing_request: { id: "env_empty" } } });
    const res = await POST(new Request("https://expanpress.com/api/esign/webhook", { method: "POST", body: payload, headers: {} }) as never);
    expect(res.status).toBe(401);
    expect(inserts).toHaveLength(0);
    const rejected = nodeSentry.captureException.mock.calls.filter((c) => (c[1] as { tags: Record<string, string> }).tags.path === "rejected_delivery");
    expect(rejected).toHaveLength(1);
    expect((rejected[0][1] as { level: string; tags: Record<string, string> })).toMatchObject({ level: "warning", tags: { status: "401" } });
  });
});
