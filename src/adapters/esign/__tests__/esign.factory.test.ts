import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { readFileSync } from "node:fs";
import { createEsignAdapter, SingleProviderEsignAdapter } from "../esign.factory.ts";
import { FirmaAdapter } from "../firma.adapter.ts";
import type { EsignSettings } from "../../../domain/settings/settings.port.ts";
import type { CreateEnvelopeCommand } from "../../../domain/esign/esign.port.ts";
import { reportPaymentFault } from "../../../../payments/src/fault_reporter.ts";

// Test world only: the e-sign factory reports through the shared fault reporter. The tests assert the report tags.
vi.mock("../../../../payments/src/fault_reporter.ts", () => ({ reportPaymentFault: vi.fn() }));

// Test world only: the single-provider factory never reaches the matrix router. Any access to it fails the test.
vi.mock("../../../infrastructure/matrix_router/matrix_router.ts", () => ({
  MatrixRouter: new Proxy({}, {
    get() {
      throw new Error("MatrixRouter must not be used by the single-provider e-sign factory");
    },
  }),
}));

function settingsWith(distribution: Array<{ provider: string; weight: number }>, fallbacks: string[] = []): EsignSettings {
  return {
    strategy: { distribution, fallbacks },
    revenueSplitDocumentPath: "legal-docs/revenue_split_agreement_v0.4.pdf",
    agreementTitle: "Creator Publishing Agreement",
  };
}

const dummyCommand: CreateEnvelopeCommand = {
  agreementPath: "agreements/prod_test.pdf",
  agreementTitle: "Creator Publishing Agreement",
  signers: [{ name: "Alex Creator", email: "alex@example.com" }],
  metadata: { productId: "prod_test", userId: "5f0c1d2e-3a4b-4c5d-8e6f-7a8b9c0d1e2f", creatorName: "Alex Creator" },
  redirectUrl: "https://expanpress.com/creator/dashboard",
  webhookUrl: "https://expanpress.com/api/esign/webhook",
};

describe("createEsignAdapter (single-provider mode)", () => {
  beforeEach(() => {
    vi.mocked(reportPaymentFault).mockClear();
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("returns a Firma-backed adapter for the primary provider, and creates the envelope through it", async () => {
    const createSpy = vi.spyOn(FirmaAdapter.prototype, "createEnvelope").mockResolvedValue({ envelopeId: "sr_1", signUrl: "https://app.firma.dev/signing/rcp_1" });
    const adapter = createEsignAdapter(settingsWith([{ provider: "firma", weight: 100 }]));
    const result = await adapter.createEnvelope(dummyCommand);
    expect(result).toEqual({ envelopeId: "sr_1", signUrl: "https://app.firma.dev/signing/rcp_1" });
    expect(createSpy).toHaveBeenCalledTimes(1);
    expect(createSpy).toHaveBeenCalledWith(dummyCommand);
  });

  it("matches the primary provider name case-insensitively", () => {
    const adapter = createEsignAdapter(settingsWith([{ provider: "Firma", weight: 100 }]));
    expect(adapter).toBeInstanceOf(SingleProviderEsignAdapter);
  });

  it("has no matrix router in the module: the factory is single-mode, not a router", () => {
    const source = readFileSync(new URL("../esign.factory.ts", import.meta.url), "utf8");
    expect(source).not.toMatch(/matrix_router|MatrixRouter/);
  });

  it("does not touch the matrix router when it creates an envelope (the mock throws on any access)", async () => {
    vi.spyOn(FirmaAdapter.prototype, "createEnvelope").mockResolvedValue({ envelopeId: "sr_2", signUrl: "https://app.firma.dev/signing/rcp_2" });
    const adapter = createEsignAdapter(settingsWith([{ provider: "firma", weight: 100 }]));
    await expect(adapter.createEnvelope(dummyCommand)).resolves.toMatchObject({ envelopeId: "sr_2" });
  });

  it("an unregistered primary fails at construction and is reported as provider_not_registered", () => {
    expect(() => createEsignAdapter(settingsWith([{ provider: "docusign", weight: 100 }]))).toThrowError(
      "E-sign provider(s) not registered: docusign",
    );
    expect(reportPaymentFault).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ tags: expect.objectContaining({ path: "provider_not_registered" }) }),
    );
  });

  it("more than one distinct primary provider is refused, because single mode has one route", () => {
    expect(() => createEsignAdapter(settingsWith([{ provider: "firma", weight: 50 }, { provider: "docusign", weight: 50 }]))).toThrowError(
      "E-sign single-provider mode needs exactly one primary provider; 2 configured",
    );
    expect(reportPaymentFault).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ tags: expect.objectContaining({ path: "provider_not_single" }) }),
    );
  });

  it("refuses evidence operations until a webhook has been validated", () => {
    const adapter = createEsignAdapter(settingsWith([{ provider: "firma", weight: 100 }]));
    expect(() => adapter.uploadConsentEvidence("path/doc.pdf", new Uint8Array())).toThrowError(
      "No e-sign provider validated this webhook — evidence operations are unavailable",
    );
    expect(() => adapter.fetchCompletedDocument("sr_3")).toThrowError(
      "No e-sign provider validated this webhook — evidence operations are unavailable",
    );
  });

  it("a validated webhook unlocks evidence operations on the same Firma adapter", async () => {
    vi.spyOn(FirmaAdapter.prototype, "parseAndValidateWebhook").mockReturnValue({ isValid: true, providerName: "firma" });
    const fetchSpy = vi.spyOn(FirmaAdapter.prototype, "fetchCompletedDocument").mockResolvedValue(new Uint8Array([37, 80, 68, 70]));
    const adapter = createEsignAdapter(settingsWith([{ provider: "firma", weight: 100 }]));
    expect(adapter.parseAndValidateWebhook("{}", {}).isValid).toBe(true);
    await expect(adapter.fetchCompletedDocument("sr_4")).resolves.toEqual(new Uint8Array([37, 80, 68, 70]));
    expect(fetchSpy).toHaveBeenCalledWith("sr_4");
  });

  it("an invalid webhook returns the provider's result as is (httpStatus kept) and keeps evidence locked", () => {
    vi.spyOn(FirmaAdapter.prototype, "parseAndValidateWebhook").mockReturnValue({ isValid: false, error: "Invalid signature", httpStatus: 401 });
    const adapter = createEsignAdapter(settingsWith([{ provider: "firma", weight: 100 }]));
    expect(adapter.parseAndValidateWebhook("{}", {})).toEqual({ isValid: false, error: "Invalid signature", httpStatus: 401 });
    expect(() => adapter.fetchCompletedDocument("sr_5")).toThrowError("No e-sign provider validated this webhook");
  });
});
