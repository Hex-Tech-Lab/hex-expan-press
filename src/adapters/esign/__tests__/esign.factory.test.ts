import { describe, it, expect, vi, afterEach } from "vitest";
import { CompositeEsignAdapter, createEsignAdapter, isProviderOutage, normalizedRoutes, type EsignAdapter } from "../esign.factory.ts";
import type { EsignSettings } from "../../../domain/settings/settings.port.ts";
import type { CreateEnvelopeCommand } from "../../../domain/esign/esign.port.ts";
import type { ProviderStrategy } from "../../../domain/settings/settings.port.ts";
import { MatrixRouter } from "../../../infrastructure/matrix_router/matrix_router.ts";
import { MatrixRouterUnavailableError } from "../../../infrastructure/matrix_router/matrix_router_errors.ts";
import { reportPaymentFault } from "../../../infrastructure/fault_reporter.ts";
import { ESIGN_CONFIG } from "../../../config/esign.ts";

// Test world only: the e-sign router reports through the shared fault reporter. The tests assert the report tags.
vi.mock("../../../infrastructure/fault_reporter.ts", () => ({ reportPaymentFault: vi.fn() }));

function createMockAdapter(name: string, overrides: Partial<EsignAdapter> = {}): EsignAdapter {
  return {
    createEnvelope: vi.fn().mockResolvedValue({
      envelopeId: `env_${name}`,
      signUrl: `https://app.${name}.test/signing/123`,
    }),
    parseAndValidateWebhook: vi.fn().mockReturnValue({ isValid: true, event: { eventId: "evt_1" } }),
    fetchCompletedDocument: vi.fn().mockResolvedValue(new Uint8Array([1, 2, 3])),
    uploadConsentEvidence: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  };
}

describe("CompositeEsignAdapter", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const dummyCommand: CreateEnvelopeCommand = {
    agreementPath: "agreements/prod_test.pdf",
    signers: [{ name: "Alex Creator", email: "alex@example.com" }],
    metadata: { productId: "prod_test", creatorName: "Alex Creator" },
    redirectUrl: "https://expanpress.com/creator/dashboard",
    webhookUrl: "https://expanpress.com/api/esign/webhook",
  };

  it("successfully creates envelope via primary provider", async () => {
    const primary = createMockAdapter("firma");
    const fallback = createMockAdapter("docusign");
    const adapterMap = new Map<string, EsignAdapter>([
      ["firma", primary],
      ["docusign", fallback],
    ]);
    const strategy: ProviderStrategy = {
      distribution: [{ provider: "firma", weight: 100 }],
      fallbacks: ["docusign"],
    };

    const composite = new CompositeEsignAdapter(strategy, adapterMap);
    const result = await composite.createEnvelope(dummyCommand);

    expect(result.envelopeId).toBe("env_firma");
    expect(primary.createEnvelope).toHaveBeenCalledWith(dummyCommand);
    expect(fallback.createEnvelope).not.toHaveBeenCalled();
  });

  describe("isProviderOutage: which failures mark a provider down for every creator", () => {
    const withStatus = (status: number) => Object.assign(new Error(`status ${status}`), { status });
    it.each([503, 500, 502, 401, 402, 403, 408, 429])("treats HTTP %i as a provider-wide outage", (status) => {
      expect(isProviderOutage(withStatus(status))).toBe(true);
    });
    it.each([400, 404, 409, 422])("treats HTTP %i as a request-level failure, not an outage", (status) => {
      expect(isProviderOutage(withStatus(status))).toBe(false);
    });
    it("treats a bare TypeError with no status as not an outage (it may come from storage, not the provider)", () => {
      expect(isProviderOutage(new TypeError("fetch failed"))).toBe(false);
    });
    it("treats a plain error with no status as not an outage", () => {
      expect(isProviderOutage(new Error("Firma response missing id/recipients"))).toBe(false);
    });
  });

  it("a request-level 400 from the primary is rethrown: no fallback, no breaker mark (it would fail on any route)", async () => {
    const badRequest = Object.assign(new Error("Firma create-and-send failed (400): bad envelope"), { status: 400 });
    const markSpy = vi.spyOn(MatrixRouter, "markProviderDown");
    const primary = createMockAdapter("firma", { createEnvelope: vi.fn().mockRejectedValue(badRequest) });
    const fallback = createMockAdapter("docusign");
    const adapterMap = new Map<string, EsignAdapter>([
      ["firma", primary],
      ["docusign", fallback],
    ]);
    const strategy: ProviderStrategy = {
      distribution: [{ provider: "firma", weight: 100 }],
      fallbacks: ["docusign"],
    };
    const composite = new CompositeEsignAdapter(strategy, adapterMap);
    await expect(composite.createEnvelope(dummyCommand)).rejects.toBe(badRequest);
    expect(fallback.createEnvelope).not.toHaveBeenCalled();
    expect(markSpy).not.toHaveBeenCalled();
  });

  it("cascades to fallback provider when primary fails", async () => {
    const primaryErr = new Error("Firma primary down (503)");
    (primaryErr as unknown as { status: number }).status = 503;
    const primary = createMockAdapter("firma", {
      createEnvelope: vi.fn().mockRejectedValue(primaryErr),
    });
    const fallback = createMockAdapter("docusign");
    const adapterMap = new Map<string, EsignAdapter>([
      ["firma", primary],
      ["docusign", fallback],
    ]);
    const strategy: ProviderStrategy = {
      distribution: [{ provider: "firma", weight: 100 }],
      fallbacks: ["docusign"],
    };

    const composite = new CompositeEsignAdapter(strategy, adapterMap);
    const result = await composite.createEnvelope(dummyCommand);

    expect(result.envelopeId).toBe("env_docusign");
    expect(primary.createEnvelope).toHaveBeenCalledWith(dummyCommand);
    expect(fallback.createEnvelope).toHaveBeenCalledWith(dummyCommand);
  });

  it("marks a failed provider down for the tracked e-sign breaker window, not MatrixRouter's built-in default (cubic, PR 170)", async () => {
    const outage = Object.assign(new Error("Firma primary down (503)"), { status: 503 });
    const markSpy = vi.spyOn(MatrixRouter, "markProviderDown").mockResolvedValue({ degraded: false });
    const adapterMap = new Map<string, EsignAdapter>([
      ["firma", createMockAdapter("firma", { createEnvelope: vi.fn().mockRejectedValue(outage) })],
      ["docusign", createMockAdapter("docusign")],
    ]);
    const strategy: ProviderStrategy = { distribution: [{ provider: "firma", weight: 100 }], fallbacks: ["docusign"] };
    await new CompositeEsignAdapter(strategy, adapterMap).createEnvelope(dummyCommand);
    expect(markSpy).toHaveBeenCalledWith("esign", "global_esign", "firma", ESIGN_CONFIG.breaker_down_ms);
    markSpy.mockClear();
    adapterMap.get("firma")!.createEnvelope = vi.fn().mockRejectedValue(outage);
    await new CompositeEsignAdapter(strategy, adapterMap, 60_000).createEnvelope(dummyCommand);
    expect(markSpy).toHaveBeenCalledWith("esign", "global_esign", "firma", 60_000);
  });

  it("normalises provider names: a fallback spelled 'Firma' behind a failed primary 'firma' is not tried again (cubic P1, PR 170)", async () => {
    const outage = Object.assign(new Error("Firma primary down (503)"), { status: 503 });
    const primary = createMockAdapter("firma", { createEnvelope: vi.fn().mockRejectedValue(outage) });
    const adapterMap = new Map<string, EsignAdapter>([["firma", primary]]);
    const strategy: ProviderStrategy = {
      distribution: [{ provider: "firma", weight: 100 }],
      fallbacks: [" Firma ", "FIRMA"],
    };

    const composite = new CompositeEsignAdapter(strategy, adapterMap);
    await expect(composite.createEnvelope(dummyCommand)).rejects.toThrow(/All configured esign providers failed/);
    expect(primary.createEnvelope).toHaveBeenCalledTimes(1);
  });

  it("normalizedRoutes sums the weights of a primary listed twice under different spellings (Sourcery, PR 175)", () => {
    expect(
      normalizedRoutes({
        distribution: [{ provider: "firma", weight: 60 }, { provider: "DocuSign", weight: 20 }, { provider: " Firma ", weight: 20 }],
        fallbacks: ["docusign"],
      }),
    ).toEqual([
      { provider: "firma", weight: 80 },
      { provider: "docusign", weight: 20 },
    ]);
  });

  it("createEsignAdapter ignores a blank fallback name, as normalizedRoutes does (cubic, PR 175)", () => {
    vi.mocked(reportPaymentFault).mockClear();
    expect(() =>
      createEsignAdapter({ strategy: { distribution: [{ provider: "firma", weight: 100 }], fallbacks: ["firma", "", "  "] } } as unknown as EsignSettings),
    ).not.toThrow();
    expect(reportPaymentFault).not.toHaveBeenCalled();
  });

  it("normalizedRoutes trims and lowercases names, drops blanks and repeats, and keeps the first (primary) weight", () => {
    expect(
      normalizedRoutes({ distribution: [{ provider: " Firma", weight: 100 }, { provider: "", weight: 5 }], fallbacks: ["firma", "DocuSign", "docusign "] }),
    ).toEqual([
      { provider: "firma", weight: 100 },
      { provider: "docusign", weight: 0 },
    ]);
  });

  it("createEsignAdapter accepts a configured name with stray spaces or capitals", () => {
    expect(() =>
      createEsignAdapter({ strategy: { distribution: [{ provider: " FIRMA ", weight: 100 }], fallbacks: [] } } as unknown as EsignSettings),
    ).not.toThrow();
  });

  it("accumulates all errors in AggregateError cause when primary and fallbacks fail (Cubic P2)", async () => {
    const primaryErr = new Error("Firma create-and-send failed (500): internal error");
    (primaryErr as unknown as { status: number }).status = 500;
    const fallbackErr = new Error("DocuSign create-and-send failed (402): insufficient credits");
    (fallbackErr as unknown as { status: number }).status = 402;

    const primary = createMockAdapter("firma", {
      createEnvelope: vi.fn().mockRejectedValue(primaryErr),
    });
    const fallback = createMockAdapter("docusign", {
      createEnvelope: vi.fn().mockRejectedValue(fallbackErr),
    });
    const adapterMap = new Map<string, EsignAdapter>([
      ["firma", primary],
      ["docusign", fallback],
    ]);
    const strategy: ProviderStrategy = {
      distribution: [{ provider: "firma", weight: 100 }],
      fallbacks: ["docusign"],
    };

    const composite = new CompositeEsignAdapter(strategy, adapterMap);
    vi.mocked(reportPaymentFault).mockClear();

    await expect(composite.createEnvelope(dummyCommand)).rejects.toThrowError(
      /All configured esign providers failed \(firma: Firma create-and-send failed \(500\): internal error; docusign: DocuSign create-and-send failed \(402\): insufficient credits\)/
    );
    // Each failed send is reported, and the total failure is reported exactly once (a silent e-sign outage is not allowed).
    expect(reportPaymentFault).toHaveBeenCalledWith(
      primaryErr,
      expect.objectContaining({ tags: expect.objectContaining({ path: "provider_failed", provider: "firma" }) }),
    );
    expect(reportPaymentFault).toHaveBeenCalledWith(
      fallbackErr,
      expect.objectContaining({ tags: expect.objectContaining({ path: "provider_failed", provider: "docusign" }) }),
    );
    const totalReports = vi.mocked(reportPaymentFault).mock.calls.filter(
      ([, ctx]) => (ctx as { tags?: { path?: string } }).tags?.path === "all_providers_failed",
    );
    expect(totalReports).toHaveLength(1);

    try {
      await composite.createEnvelope(dummyCommand);
      expect.fail("Should have thrown");
    } catch (err: unknown) {
      expect(err).toBeInstanceOf(Error);
      const e = err as Error;
      expect(e.cause).toBeInstanceOf(AggregateError);
      const agg = e.cause as AggregateError;
      expect(agg.errors).toHaveLength(2);
      expect(agg.errors[0]).toBe(primaryErr);
      expect(agg.errors[1]).toBe(fallbackErr);
      expect((agg.errors[1] as unknown as { status: number }).status).toBe(402);
    }
  });

  it("reports the outage of the only provider once", async () => {
    const outage = Object.assign(new Error("Firma create-and-send failed (503): no error code"), { status: 503 });
    const only = createMockAdapter("firma", { createEnvelope: vi.fn().mockRejectedValue(outage) });
    vi.spyOn(MatrixRouter, "markProviderDown").mockResolvedValueOnce({ degraded: false });
    vi.mocked(reportPaymentFault).mockClear();
    const composite = new CompositeEsignAdapter({ distribution: [{ provider: "firma", weight: 100 }], fallbacks: [] }, new Map([["firma", only]]));
    await expect(composite.createEnvelope(dummyCommand)).rejects.toThrow("All configured esign providers failed (firma: Firma create-and-send failed (503): no error code)");
    expect(vi.mocked(reportPaymentFault).mock.calls).toEqual([[outage, { area: "esign.router", level: "error", tags: { path: "provider_failed", provider: "firma" } }]]);
  });

  it("reports a breaker write that comes back degraded (markProviderDown does not throw on a failed Redis save)", async () => {
    const primaryErr = Object.assign(new Error("Firma create-and-send failed (500)"), { status: 500 });
    const primary = createMockAdapter("firma", { createEnvelope: vi.fn().mockRejectedValue(primaryErr) });
    const fallback = createMockAdapter("docusign");
    const adapterMap = new Map<string, EsignAdapter>([
      ["firma", primary],
      ["docusign", fallback],
    ]);
    const strategy: ProviderStrategy = {
      distribution: [{ provider: "firma", weight: 100 }],
      fallbacks: ["docusign"],
    };
    vi.spyOn(MatrixRouter, "markProviderDown").mockResolvedValueOnce({ degraded: true });
    vi.mocked(reportPaymentFault).mockClear();

    const composite = new CompositeEsignAdapter(strategy, adapterMap);
    await expect(composite.createEnvelope(dummyCommand)).resolves.toMatchObject({ envelopeId: "env_docusign" });
    expect(reportPaymentFault).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringContaining("was not saved") }),
      expect.objectContaining({ level: "error", tags: expect.objectContaining({ path: "breaker_mark_failed", provider: "firma" }) }),
    );
  });

  it("reports a failed breaker write and still falls back to the next provider", async () => {
    const primaryErr = new Error("Firma create-and-send failed (500)");
    (primaryErr as unknown as { status: number }).status = 500;
    const primary = createMockAdapter("firma", { createEnvelope: vi.fn().mockRejectedValue(primaryErr) });
    const fallback = createMockAdapter("docusign");
    const adapterMap = new Map<string, EsignAdapter>([
      ["firma", primary],
      ["docusign", fallback],
    ]);
    const strategy: ProviderStrategy = {
      distribution: [{ provider: "firma", weight: 100 }],
      fallbacks: ["docusign"],
    };
    vi.spyOn(MatrixRouter, "markProviderDown").mockRejectedValueOnce(new Error("redis unavailable"));
    vi.mocked(reportPaymentFault).mockClear();

    const composite = new CompositeEsignAdapter(strategy, adapterMap);
    await expect(composite.createEnvelope(dummyCommand)).resolves.toMatchObject({ envelopeId: "env_docusign" });
    expect(reportPaymentFault).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ tags: expect.objectContaining({ path: "breaker_mark_failed", provider: "firma" }) }),
    );
  });

  it("a provider name that is not registered fails at construction and is reported as provider_not_registered", () => {
    vi.mocked(reportPaymentFault).mockClear();
    const settings = { strategy: { distribution: [{ provider: "bogus", weight: 100 }], fallbacks: [] } } as unknown as EsignSettings;
    expect(() => createEsignAdapter(settings)).toThrowError("E-sign provider(s) not registered: bogus");
    expect(reportPaymentFault).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ tags: expect.objectContaining({ path: "provider_not_registered" }) }),
    );
  });

  it("requires a validated webhook before evidence operations", () => {
    const adapterMap = new Map<string, EsignAdapter>([["firma", createMockAdapter("firma")]]);
    const strategy: ProviderStrategy = {
      distribution: [{ provider: "firma", weight: 100 }],
      fallbacks: [],
    };
    const composite = new CompositeEsignAdapter(strategy, adapterMap);

    expect(() => composite.fetchCompletedDocument("env_1")).toThrowError(
      "No e-sign provider validated this webhook — evidence operations are unavailable"
    );
    expect(() => composite.uploadConsentEvidence("path/doc.pdf", new Uint8Array())).toThrowError(
      "No e-sign provider validated this webhook — evidence operations are unavailable"
    );
  });

  it("an empty adapter map answers an unverified delivery 401 (httpStatus), so the route never quarantines it", () => {
    const composite = new CompositeEsignAdapter({ distribution: [], fallbacks: [] } as never, new Map());
    const result = composite.parseAndValidateWebhook("{}", {});
    expect(result).toMatchObject({ isValid: false, httpStatus: 401 });
  });

  it("fails closed on MatrixRouterUnavailableError and never calls a provider", async () => {
    vi.spyOn(MatrixRouter, "getNextProvider").mockRejectedValueOnce(
      new MatrixRouterUnavailableError("esign", "global_esign")
    );
    const primary = createMockAdapter("firma");
    const fallback = createMockAdapter("docusign");
    const adapterMap = new Map<string, EsignAdapter>([
      ["firma", primary],
      ["docusign", fallback],
    ]);
    const strategy: ProviderStrategy = {
      distribution: [{ provider: "firma", weight: 100 }],
      fallbacks: ["docusign"],
    };

    const composite = new CompositeEsignAdapter(strategy, adapterMap);
    vi.mocked(reportPaymentFault).mockClear();
    const err = await composite.createEnvelope(dummyCommand).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(Error);
    expect((err as Error).cause).toBeInstanceOf(AggregateError);
    expect(((err as Error).cause as AggregateError).errors[0]).toBeInstanceOf(MatrixRouterUnavailableError);
    expect(primary.createEnvelope).not.toHaveBeenCalled();
    expect(fallback.createEnvelope).not.toHaveBeenCalled();
    // A router failure is reported under its own tag, not as every provider failing.
    expect(reportPaymentFault).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ tags: expect.objectContaining({ path: "router_failed" }) }),
    );
  });
});
