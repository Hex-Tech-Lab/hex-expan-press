import { describe, it, expect, vi, beforeEach } from "vitest";
import type { SettingsRegistryPort } from "../../domain/settings/settings.port.ts";
import { ESIGN_CONFIG } from "../../config/esign.ts";

const mockCreateEnvelope = vi.hoisted(() => vi.fn());
const mockGetSupabaseAdmin = vi.hoisted(() => vi.fn());

vi.mock("../../../payments/src/supabase_admin.ts", () => ({
  getSupabaseAdmin: (...args: unknown[]) => mockGetSupabaseAdmin(...args),
}));

vi.mock("../../adapters/esign/esign.factory.ts", () => ({
  createEsignAdapter: () => ({
    createEnvelope: (...args: unknown[]) => mockCreateEnvelope(...args),
  }),
}));

vi.mock("../../../payments/src/fault_reporter.ts", () => ({ reportPaymentFault: vi.fn() }));

import { createEsignEnvelopeUseCase } from "../create_esign_envelope.ts";
import { EsignLegalNameUnavailableError } from "../../domain/esign/legal_name_unavailable.ts";
import { reportPaymentFault } from "../../../payments/src/fault_reporter.ts";

const REQUEST = {
  productId: "prod_1",
  userId: "user_1",
  userEmail: "creator@example.com",
  hostUrl: "https://expanpress.com",
};

const settingsRegistry: SettingsRegistryPort = {
  getPortalSettings: vi.fn().mockResolvedValue({
    esign: {
      strategy: { mode: "2d", distribution: [{ provider: "firma", weight: 100 }], fallbacks: [] },
      revenueSplitDocumentPath: "agreements/revenue_split.pdf",
      agreementTitle: "Creator Publishing Agreement",
    },
    payments: {
      checkoutStrategy: { mode: "single", distribution: [{ provider: "paddle", weight: 100 }], fallbacks: [] },
    },
  }),
};

type LookupResult = { data: unknown; error: unknown };
/** One scripted outcome per attempt: a lookup result, or an Error that the lookup throws. The last step repeats. */
type Step = LookupResult | Error;

/** A service-role client double. Each attempt consumes the next consent step; a user step is consumed only when the consent lookup succeeded. */
function fakeAdmin(consentSteps: Step[], userSteps: Step[]) {
  let consentCalls = 0;
  let userCalls = 0;
  const pick = (steps: Step[], index: number): LookupResult => {
    const step = steps[Math.min(index, steps.length - 1)];
    if (step instanceof Error) throw step;
    return step;
  };
  const chain = (): Record<string, unknown> => {
    const self: Record<string, unknown> = {};
    const link = () => self;
    self.select = vi.fn(link);
    self.eq = vi.fn(link);
    self.order = vi.fn(link);
    self.limit = vi.fn(async () => pick(consentSteps, consentCalls++));
    return self;
  };
  return {
    from: vi.fn(() => chain()),
    auth: { admin: { getUserById: vi.fn(async () => pick(userSteps, userCalls++)) } },
  };
}

const TYPED_NAME_OK: LookupResult = { data: [{ typed_name: "Ada Lovelace" }], error: null };
const NO_CONSENT_ROWS: LookupResult = { data: [], error: null };
const CONSENT_LOOKUP_ERROR: LookupResult = { data: null, error: { message: "consents table unavailable" } };
const USER_WITH_NAME: LookupResult = { data: { user: { user_metadata: { name: "Ada Lovelace" } } }, error: null };
const USER_WITHOUT_NAME: LookupResult = { data: { user: { user_metadata: {} } }, error: null };
const USER_LOOKUP_ERROR: LookupResult = { data: null, error: { message: "auth admin unavailable" } };

describe("createEsignEnvelopeUseCase — unconfigured Supabase admin client guard", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockCreateEnvelope.mockResolvedValue({
      envelopeId: "env_fallback",
      signUrl: "https://app.firma.test/signing/fallback",
    });
  });

  it("throws when getSupabaseAdmin() returns null and does not silently succeed", async () => {
    mockGetSupabaseAdmin.mockResolvedValueOnce(null);

    await expect(createEsignEnvelopeUseCase(REQUEST, settingsRegistry)).rejects.toThrow(/service-role Supabase client unconfigured/);

    expect(mockCreateEnvelope).not.toHaveBeenCalled();
  });
});

describe("createEsignEnvelopeUseCase — the legal name never falls back to the email", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockCreateEnvelope.mockResolvedValue({ envelopeId: "env_ok", signUrl: "https://app.firma.test/signing/ok" });
  });

  it("uses the typed C1 name as the legal name when both lookups succeed", async () => {
    mockGetSupabaseAdmin.mockResolvedValueOnce(fakeAdmin([TYPED_NAME_OK], [USER_WITHOUT_NAME]));

    await createEsignEnvelopeUseCase(REQUEST, settingsRegistry);

    expect(mockCreateEnvelope).toHaveBeenCalledTimes(1);
    expect(mockCreateEnvelope.mock.calls[0][0].signers[0].name).toBe("Ada Lovelace");
  });

  it("a lookup that fails once and then succeeds is retried: the envelope is created with the typed name", async () => {
    mockGetSupabaseAdmin.mockResolvedValueOnce(fakeAdmin([CONSENT_LOOKUP_ERROR, TYPED_NAME_OK], [USER_WITHOUT_NAME]));

    await createEsignEnvelopeUseCase(REQUEST, settingsRegistry);

    expect(mockCreateEnvelope).toHaveBeenCalledTimes(1);
    expect(mockCreateEnvelope.mock.calls[0][0].signers[0].name).toBe("Ada Lovelace");
  });

  it("the envelope command carries the registry agreement title, not the retired Revenue-Split title (ADR 0075)", async () => {
    mockGetSupabaseAdmin.mockResolvedValueOnce(fakeAdmin([TYPED_NAME_OK], [USER_WITHOUT_NAME]));

    await createEsignEnvelopeUseCase(REQUEST, settingsRegistry);

    expect(mockCreateEnvelope.mock.calls[0][0].agreementTitle).toBe("Creator Publishing Agreement");
  });

  it("H1: every retry is logged as a warning with its attempt number and reason", async () => {
    mockGetSupabaseAdmin.mockResolvedValueOnce(fakeAdmin([CONSENT_LOOKUP_ERROR, CONSENT_LOOKUP_ERROR, TYPED_NAME_OK], [USER_WITHOUT_NAME]));

    await createEsignEnvelopeUseCase(REQUEST, settingsRegistry);

    const retries = vi.mocked(reportPaymentFault).mock.calls.filter(
      ([, context]) => (context as { tags?: { path?: string } }).tags?.path === "legal_name_lookup_retry",
    );
    expect(retries).toHaveLength(2);
    expect(retries[0][1]).toEqual(expect.objectContaining({
      level: "warning",
      extra: expect.objectContaining({ attempt: 1, attempts: ESIGN_CONFIG.legal_name_lookup_attempts, reason: expect.stringContaining("consents table unavailable") }),
    }));
    expect(retries[1][1]).toEqual(expect.objectContaining({ extra: expect.objectContaining({ attempt: 2 }) }));
  });

  it("H1: when the retries are exhausted, the Sentry report carries the retries_exhausted reason tag", async () => {
    mockGetSupabaseAdmin.mockResolvedValueOnce(fakeAdmin([CONSENT_LOOKUP_ERROR], [USER_WITHOUT_NAME]));

    await expect(createEsignEnvelopeUseCase(REQUEST, settingsRegistry)).rejects.toBeInstanceOf(EsignLegalNameUnavailableError);

    expect(reportPaymentFault).toHaveBeenLastCalledWith(
      expect.any(EsignLegalNameUnavailableError),
      expect.objectContaining({ tags: expect.objectContaining({ path: "legal_name_lookup_failed", reason: "retries_exhausted" }) }),
    );
  });

  it("a consent lookup that keeps failing stops at the configured cap: a retryable failure, no envelope, the email never the name, and the fault reported", async () => {
    const admin = fakeAdmin([CONSENT_LOOKUP_ERROR], [USER_WITH_NAME]);
    mockGetSupabaseAdmin.mockResolvedValueOnce(admin);

    const err = await createEsignEnvelopeUseCase(REQUEST, settingsRegistry).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(EsignLegalNameUnavailableError);
    expect((err as EsignLegalNameUnavailableError).retryable).toBe(true);
    expect(admin.from).toHaveBeenCalledTimes(ESIGN_CONFIG.legal_name_lookup_attempts);
    expect(mockCreateEnvelope).not.toHaveBeenCalled();
    expect(String((err as Error).message)).not.toContain(REQUEST.userEmail);
    expect(vi.mocked(reportPaymentFault)).toHaveBeenCalledWith(
      expect.any(EsignLegalNameUnavailableError),
      expect.objectContaining({ area: "esign.create", tags: expect.objectContaining({ path: "legal_name_lookup_failed" }) }),
    );
  });

  it("a consent lookup that throws on every attempt is the same retryable failure", async () => {
    mockGetSupabaseAdmin.mockResolvedValueOnce(
      fakeAdmin([new Error("connection reset")], [USER_WITH_NAME]),
    );

    const err = await createEsignEnvelopeUseCase(REQUEST, settingsRegistry).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(EsignLegalNameUnavailableError);
    expect((err as EsignLegalNameUnavailableError).retryable).toBe(true);
    expect(mockCreateEnvelope).not.toHaveBeenCalled();
    expect(vi.mocked(reportPaymentFault)).toHaveBeenCalledWith(
      expect.any(EsignLegalNameUnavailableError),
      expect.objectContaining({ tags: expect.objectContaining({ path: "legal_name_lookup_failed" }) }),
    );
  });

  it("an auth user lookup that keeps failing is a retryable failure, even when a consent name exists", async () => {
    mockGetSupabaseAdmin.mockResolvedValueOnce(fakeAdmin([TYPED_NAME_OK], [USER_LOOKUP_ERROR]));

    const err = await createEsignEnvelopeUseCase(REQUEST, settingsRegistry).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(EsignLegalNameUnavailableError);
    expect((err as EsignLegalNameUnavailableError).retryable).toBe(true);
    expect(mockCreateEnvelope).not.toHaveBeenCalled();
  });

  it("both lookups succeed but no two-part name exists: refused, not sent with the email as the name (not retryable)", async () => {
    mockGetSupabaseAdmin.mockResolvedValueOnce(fakeAdmin([NO_CONSENT_ROWS], [USER_WITHOUT_NAME]));

    await expect(createEsignEnvelopeUseCase(REQUEST, settingsRegistry)).rejects.toThrow(/no two-part legal name/);

    expect(mockCreateEnvelope).not.toHaveBeenCalled();
    expect(vi.mocked(reportPaymentFault)).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ tags: expect.objectContaining({ path: "legal_name_missing" }) }),
    );
  });
});
