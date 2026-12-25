// Sprint-10 audit remediation coverage for processEsignWebhookUseCase:
//   F1 (P0): the signed PDF must be fetched, uploaded to Storage and
//            read-back verified BEFORE any consent row is written — the
//            previously fabricated evidencePath pointed at objects that
//            never existed. Any evidence failure aborts with no DB write.
//   ADR 0115: book, person and wording come from my own envelope record, and
//            the fingerprint from the signed PDF, never from the message.
//   F5 (P1): validation failures throw the typed WebhookValidationError so
//            route classification no longer depends on error prose.
import { describe, it, expect, vi, beforeEach } from "vitest";
import { createHash } from "node:crypto";
import { WebhookValidationError } from "../../domain/webhook/webhook_errors.ts";
import type { EsignEnvelopeRecord } from "../../domain/esign/envelope_store.ts";
import type { WebhookEvent, WebhookValidationResult } from "../../domain/esign/esign.port.ts";
import { ADAPTER_MISSING_ENVELOPE_ID } from "../../domain/esign/evidence_queue.ts";

// A lowercase UUID: the Storage path rule (consent evidence) requires one as the first segment.
const USER_UUID = "57596c19-c550-4bde-b17a-e87b86d005c5";
const AGREEMENT_PDF_BYTES = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31]); // "%PDF-1"
const VALID_HASH = createHash("sha256").update(AGREEMENT_PDF_BYTES).digest("hex");

const firmaMock = vi.hoisted(() => ({
  parseResult: null as unknown,
  fetchCompletedDocument: vi.fn(),
  uploadConsentEvidence: vi.fn(),
}));

vi.mock("../../adapters/esign/esign.factory.ts", () => ({
  createEsignAdapter: () => ({
    forProvider() { return this; },
    parseAndValidateWebhook: () => firmaMock.parseResult,
    fetchCompletedDocument: (envelopeId: string) => firmaMock.fetchCompletedDocument(envelopeId),
    uploadConsentEvidence: (objectPath: string, bytes: Uint8Array) => firmaMock.uploadConsentEvidence(objectPath, bytes),
  }),
}));

function completedEvent(overrides: Partial<WebhookEvent> = {}): WebhookEvent {
  return {
    eventType: "envelope.completed",
    envelopeId: "env_f125",
    ...overrides,
  };
}

function validParseResult(event: WebhookEvent): WebhookValidationResult {
  return { isValid: true, providerName: "firma", event };
}

/** Answers every lookup with the record this envelope would have been stored with. */
const recordFor = (signerId = USER_UUID) =>
  vi.fn(async (provider: string, envelopeId: string): Promise<EsignEnvelopeRecord | null> => ({
    provider, envelopeId, kind: "C3_revenue_split", productId: "prod_1", signerId, textVersion: "v1.0", providerMode: "test",
  }));

function makeDatabase(signerId?: string) {
  return {
    submitConsent: vi.fn<(command: Record<string, unknown>) => Promise<void>>(() => Promise.resolve()),
    findEnvelope: recordFor(signerId),
    hasConsentFor: vi.fn<(kind: string, externalRef: string) => Promise<boolean>>(() => Promise.resolve(false)),
  };
}

const settings = { getPortalSettings: () => Promise.resolve({ esign: {} }) };
const request = { body: "{}", headers: {}, ip: "203.0.113.7", userAgent: "firma-webhook/1.0" };

describe("processEsignWebhookUseCase — path gate (F-07): refused before any path is built or uploaded", () => {
  beforeEach(() => {
    firmaMock.parseResult = null;
    firmaMock.fetchCompletedDocument.mockReset();
    firmaMock.uploadConsentEvidence.mockReset();
  });

  async function expectRefusedBeforeAnySideEffect(event: WebhookEvent, signerId?: string): Promise<void> {
    firmaMock.parseResult = validParseResult(event);
    const database = makeDatabase(signerId);
    const { webhookThenJob } = await import("../../../tests/helpers/esign-direct-queue.ts");
    const err = await webhookThenJob(request, settings as never, database as never).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(WebhookValidationError);
    expect((err as WebhookValidationError).httpStatus).toBe(400);
    expect(firmaMock.fetchCompletedDocument).not.toHaveBeenCalled();
    expect(firmaMock.uploadConsentEvidence).not.toHaveBeenCalled();
    expect(database.hasConsentFor).not.toHaveBeenCalled();
    expect(database.submitConsent).not.toHaveBeenCalled();
  }

  it.each([
    ["a path-traversal envelopeId", "../other-user/evil"],
    ["an envelopeId containing a slash", "env/evil"],
    ["an envelopeId containing a dot", "env.1"],
    ["an empty envelopeId", ""],
    ["an envelopeId over 128 characters", "e".repeat(129)],
  ])("refuses %s before fetch, upload or insert", async (_label, envelopeId) => {
    await expectRefusedBeforeAnySideEffect(completedEvent({ envelopeId }));
  });

  it.each([
    ["a non-UUID userId", "user_9"],
    ["an uppercase UUID (the DB CHECK accepts lowercase only)", "57596C19-C550-4BDE-B17A-E87B86D005C5"],
    ["a traversal userId", "../57596c19-c550-4bde-b17a-e87b86d005c5"],
  ])("refuses %s before fetch, upload or insert", async (_label, userId) => {
    await expectRefusedBeforeAnySideEffect(completedEvent(), userId);
  });
});

describe("processEsignWebhookUseCase — evidence-before-insert (F1)", () => {
  beforeEach(() => {
    firmaMock.parseResult = null;
    firmaMock.fetchCompletedDocument.mockReset();
    firmaMock.uploadConsentEvidence.mockReset();
  });

  it("fetches the signed PDF, uploads it at the exact contract path, THEN inserts the consent", async () => {
    firmaMock.parseResult = validParseResult(completedEvent());
    let uploadedBytes: Uint8Array | null = null;
    const callOrder: string[] = [];
    firmaMock.fetchCompletedDocument.mockImplementation((envelopeId: string) => {
      callOrder.push(`fetch:${envelopeId}`);
      return Promise.resolve(AGREEMENT_PDF_BYTES);
    });
    firmaMock.uploadConsentEvidence.mockImplementation((objectPath: string, bytes: Uint8Array) => {
      callOrder.push(`upload:${objectPath}`);
      uploadedBytes = bytes;
      return Promise.resolve(bytes);
    });
    const database = {
      findEnvelope: recordFor(),
      hasConsentFor: vi.fn(() => Promise.resolve(false)),
      submitConsent: vi.fn((command: { evidencePath?: string }) => {
        callOrder.push(`insert:${command.evidencePath}`);
        return Promise.resolve();
      }),
    };

    const { webhookThenJob } = await import("../../../tests/helpers/esign-direct-queue.ts");
    await webhookThenJob(request, settings as never, database as never);

    expect(callOrder).toEqual([
      "fetch:env_f125",
      `upload:${USER_UUID}/env_f125.pdf`,
      `insert:${USER_UUID}/env_f125.pdf`,
    ]);
    expect(uploadedBytes).toBe(AGREEMENT_PDF_BYTES);
    expect(database.submitConsent).toHaveBeenCalledTimes(1);
    expect(database.submitConsent.mock.calls[0][0]).toMatchObject({
      evidencePath: `${USER_UUID}/env_f125.pdf`,
      documentSha256: VALID_HASH,
      externalRef: "env_f125",
    });
  });

  it("does NOT insert a consent when the storage upload fails (500 → Firma retries, no phantom evidence)", async () => {
    firmaMock.parseResult = validParseResult(completedEvent());
    firmaMock.fetchCompletedDocument.mockReturnValue(Promise.resolve(AGREEMENT_PDF_BYTES));
    firmaMock.uploadConsentEvidence.mockReturnValue(Promise.reject(new Error("Consent evidence upload failed (502)")));
    const database = makeDatabase();

    const { webhookThenJob } = await import("../../../tests/helpers/esign-direct-queue.ts");
    await expect(webhookThenJob(request, settings as never, database as never)).rejects.toThrow(
      /Consent evidence upload failed/,
    );

    expect(firmaMock.fetchCompletedDocument).toHaveBeenCalledTimes(1);
    expect(firmaMock.uploadConsentEvidence).toHaveBeenCalledTimes(1);
    expect(database.submitConsent).not.toHaveBeenCalled();
  });

  it("does NOT upload or insert when the completed-document fetch fails", async () => {
    firmaMock.parseResult = validParseResult(completedEvent());
    firmaMock.fetchCompletedDocument.mockReturnValue(
      Promise.reject(new Error("Firma completed-document fetch failed (503) for envelope env_f125")),
    );
    const database = makeDatabase();

    const { webhookThenJob } = await import("../../../tests/helpers/esign-direct-queue.ts");
    await expect(webhookThenJob(request, settings as never, database as never)).rejects.toThrow(
      /completed-document fetch failed/,
    );

    expect(firmaMock.uploadConsentEvidence).not.toHaveBeenCalled();
    expect(database.submitConsent).not.toHaveBeenCalled();
  });

  it("keeps the replay path acknowledged-200 with an idempotent re-upload before the insert", async () => {
    firmaMock.parseResult = validParseResult(completedEvent());
    firmaMock.fetchCompletedDocument.mockReturnValue(Promise.resolve(AGREEMENT_PDF_BYTES));
    firmaMock.uploadConsentEvidence.mockImplementation(async (_path: string, bytes: Uint8Array) => bytes);
    const replayError = Object.assign(new Error("duplicate key value violates unique constraint"), {
      code: "23505",
      constraint: "consents_kind_external_ref_uidx",
    });
    const database = {
      submitConsent: vi.fn(() => Promise.reject(replayError)),
      findEnvelope: recordFor(),
      hasConsentFor: vi.fn(() => Promise.resolve(false)),
    };

    const { webhookThenJob } = await import("../../../tests/helpers/esign-direct-queue.ts");
    await expect(webhookThenJob(request, settings as never, database as never)).resolves.toBeUndefined();
  });
});

describe("processEsignWebhookUseCase — replay pre-check (P2, PR #78)", () => {
  beforeEach(() => {
    firmaMock.parseResult = null;
    firmaMock.fetchCompletedDocument.mockReset();
    firmaMock.uploadConsentEvidence.mockReset();
  });

  it("on hasConsentFor=true: skips fetch/upload/insert and resolves 200", async () => {
    firmaMock.parseResult = validParseResult(
      completedEvent(),
    );
    const database = {
      hasConsentFor: vi.fn<(kind: string, externalRef: string) => Promise<boolean>>((_kind, ref) =>
        ref === "env_f125" ? Promise.resolve(true) : Promise.resolve(false),
      ),
      submitConsent: vi.fn(() => Promise.resolve()),
      findEnvelope: recordFor(),
    };

    const { webhookThenJob } = await import("../../../tests/helpers/esign-direct-queue.ts");
    await expect(webhookThenJob(request, settings as never, database as never)).resolves.toBeUndefined();

    expect(database.hasConsentFor).toHaveBeenCalledWith("C3_revenue_split", "env_f125");
    expect(firmaMock.fetchCompletedDocument).not.toHaveBeenCalled();
    expect(firmaMock.uploadConsentEvidence).not.toHaveBeenCalled();
    expect(database.submitConsent).not.toHaveBeenCalled();
  });

  it("on hasConsentFor=true: logs the acknowledged replay", async () => {
    firmaMock.parseResult = validParseResult(
      completedEvent(),
    );
    const database = {
      hasConsentFor: vi.fn(() => Promise.resolve(true)),
      submitConsent: vi.fn(() => Promise.resolve()),
      findEnvelope: recordFor(),
    };
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});

    const { webhookThenJob } = await import("../../../tests/helpers/esign-direct-queue.ts");
    await expect(webhookThenJob(request, settings as never, database as never)).resolves.toBeUndefined();

    expect(firmaMock.fetchCompletedDocument).not.toHaveBeenCalled();
    expect(firmaMock.uploadConsentEvidence).not.toHaveBeenCalled();
    expect(database.submitConsent).not.toHaveBeenCalled();
    expect(infoSpy).toHaveBeenCalledWith(expect.stringContaining("acknowledged replayed envelope envelope_id=env_f125"));
    infoSpy.mockRestore();
  });

  it("on hasConsentFor lookup failure: falls through to the evidence+insert flow", async () => {
    firmaMock.parseResult = validParseResult(completedEvent());
    firmaMock.fetchCompletedDocument.mockReturnValue(Promise.resolve(AGREEMENT_PDF_BYTES));
    firmaMock.uploadConsentEvidence.mockImplementation(async (_path: string, bytes: Uint8Array) => bytes);
    const database = {
      hasConsentFor: vi.fn(() => Promise.reject(new Error("consents lookup failed (503)"))),
      submitConsent: vi.fn(() => Promise.resolve()),
      findEnvelope: recordFor(),
    };

    const { webhookThenJob } = await import("../../../tests/helpers/esign-direct-queue.ts");
    await expect(webhookThenJob(request, settings as never, database as never)).resolves.toBeUndefined();

    expect(firmaMock.fetchCompletedDocument).toHaveBeenCalledTimes(1);
    expect(firmaMock.uploadConsentEvidence).toHaveBeenCalledTimes(1);
    expect(database.submitConsent).toHaveBeenCalledTimes(1);
  });
});

describe("processEsignWebhookUseCase — facts come from my own record (ADR 0115)", () => {
  beforeEach(() => {
    firmaMock.parseResult = validParseResult(completedEvent());
    firmaMock.fetchCompletedDocument.mockReset().mockResolvedValue(AGREEMENT_PDF_BYTES);
    firmaMock.uploadConsentEvidence.mockReset().mockImplementation(async (_path: string, bytes: Uint8Array) => bytes);
  });

  const run = async (database: object) => {
    const { webhookThenJob } = await import("../../../tests/helpers/esign-direct-queue.ts");
    return webhookThenJob(request, settings as never, database as never);
  };

  it("records the stored book, person and wording, and the fingerprint of the signed PDF", async () => {
    const database = makeDatabase();
    await run(database);
    expect(database.findEnvelope).toHaveBeenCalledWith("firma", "env_f125");
    expect(database.submitConsent.mock.calls[0][0]).toMatchObject({
      productId: "prod_1", userId: USER_UUID, kind: "C3_revenue_split", textVersion: "v1.0", documentSha256: VALID_HASH, authProvider: "firma",
    });
  });

  it("refuses an envelope that was never recorded with a final 400, before any side effect", async () => {
    const database = { ...makeDatabase(), findEnvelope: vi.fn(async () => null) };
    const err = await run(database).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(WebhookValidationError);
    expect(err).toMatchObject({ httpStatus: 400, message: expect.stringContaining("env_f125 was never recorded here") });
    for (const effect of [firmaMock.fetchCompletedDocument, firmaMock.uploadConsentEvidence, database.submitConsent, database.hasConsentFor]) {
      expect(effect).not.toHaveBeenCalled();
    }
  });

  it("lets a failed lookup through as a server fault, so the provider delivers again", async () => {
    const database = { ...makeDatabase(), findEnvelope: vi.fn(() => Promise.reject(new Error("read down"))) };
    const err = await run(database).catch((e: unknown) => e);
    expect(err).not.toBeInstanceOf(WebhookValidationError);
    expect(err).toMatchObject({ message: "read down" });
    expect(database.submitConsent).not.toHaveBeenCalled();
  });

  it("does not look up the placeholder of a message without an envelope id", async () => {
    firmaMock.parseResult = validParseResult(completedEvent({ envelopeId: ADAPTER_MISSING_ENVELOPE_ID }));
    const database = makeDatabase();
    await expect(run(database)).rejects.toBeInstanceOf(WebhookValidationError);
    expect(database.findEnvelope).not.toHaveBeenCalled();
  });

  it("does nothing for an event that is not a completed envelope", async () => {
    firmaMock.parseResult = validParseResult(completedEvent({ eventType: "unknown" }));
    const database = makeDatabase();
    await run(database);
    expect(database.findEnvelope).not.toHaveBeenCalled();
    expect(database.submitConsent).not.toHaveBeenCalled();
  });
});

describe("processEsignWebhookUseCase — typed validation errors (F5)", () => {
  beforeEach(() => {
    firmaMock.parseResult = null;
    firmaMock.fetchCompletedDocument.mockReset();
    firmaMock.uploadConsentEvidence.mockReset();
  });

  it("throws WebhookValidationError (400) when the provider rejects the webhook signature", async () => {
    firmaMock.parseResult = { isValid: false, error: "Invalid signature" } as WebhookValidationResult;
    const database = makeDatabase();

    const { webhookThenJob } = await import("../../../tests/helpers/esign-direct-queue.ts");
    await expect(webhookThenJob(request, settings as never, database as never)).rejects.toMatchObject({
      name: "WebhookValidationError",
      httpStatus: 400,
    });
    expect(database.submitConsent).not.toHaveBeenCalled();
  });
});

describe("WebhookValidationError classification contract (F5)", () => {
  it("a REWORDED message still classifies as validation (instanceof wins over prose)", () => {
    const reworded = new WebhookValidationError("signature stale and unrecognizable for envelope env_f125");
    expect(reworded).toBeInstanceOf(WebhookValidationError);
    expect(reworded.httpStatus).toBe(400);
    expect(reworded.message).not.toContain("validation failed");
  });

  it("a plain infra Error mentioning validation is NOT typed (route must 500, not 400)", () => {
    const infra = new Error("consent evidence verification pipeline unavailable before validation");
    expect(infra).not.toBeInstanceOf(WebhookValidationError);
  });
});
