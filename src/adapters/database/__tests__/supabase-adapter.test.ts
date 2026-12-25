// Regression test for the Wave 6 defect class: webhook routes construct
// their adapters BEFORE the fail-closed HMAC gate runs, so an eagerly-built
// Supabase client turned an unconfigured environment into a pre-auth 500
// that masked signature-validation failures (the 400 contract). The client
// must be created lazily at the point of real DB work — construction with
// no env configured must not throw, and the configuration error must
// surface only when the adapter is actually used.
import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";

const createClientMock = vi.fn();

vi.mock("@supabase/supabase-js", () => ({
  createClient: ((...args: unknown[]) => createClientMock(...(args as []))) as never,
}));

import { SupabaseAdapter } from "../supabase.adapter";

describe("SupabaseAdapter lazy client (webhook pre-auth contract)", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    createClientMock.mockReset();
  });

  it("constructs with no env configured — signature validation gates first", () => {
    vi.stubEnv("SUPABASE_URL", "");
    vi.stubEnv("SUPABASE_SECRET_KEY", "");
    expect(() => new SupabaseAdapter()).not.toThrow();
    // Construction must not touch the Supabase SDK at all.
    expect(createClientMock).not.toHaveBeenCalled();
  });

  it("surfaces the configuration error only when the adapter is actually used", async () => {
    vi.stubEnv("SUPABASE_URL", "");
    vi.stubEnv("SUPABASE_SECRET_KEY", "");
    createClientMock.mockImplementation(() => {
      throw new Error("supabaseKey is required.");
    });
    const adapter = new SupabaseAdapter();
    await expect(
      adapter.submitConsent({
        productId: "p1",
        userId: "u1",
        kind: "C3_revenue_split",
        decision: "given",
        textVersion: "v1.0",
        documentSha256: "abc",
        typedName: "t",
        ip: "0.0.0.0",
        userAgent: "test",
        authProvider: "firma",
        externalRef: "e1",
        evidencePath: "p",
      }),
    ).rejects.toThrow("supabaseKey is required.");
  });

  it("extracts constraint name from error.message with error.constraint fallback", async () => {
    vi.stubEnv("SUPABASE_URL", "https://example.supabase.co");
    vi.stubEnv("SUPABASE_SECRET_KEY", "secret");
    createClientMock.mockImplementation(() => ({
      rpc: vi.fn(async () => ({
        error: {
          code: "23505",
          message: 'duplicate key value violates unique constraint "consents_kind_external_ref_uidx"',
        },
      })),
    }));
    const adapter = new SupabaseAdapter();
    const err = await adapter.submitConsent({
      productId: "p1",
      userId: "u1",
      kind: "C3_revenue_split",
      decision: "given",
      textVersion: "v1.0",
      documentSha256: "abc",
      typedName: "t",
      ip: "0.0.0.0",
      userAgent: "test",
      authProvider: "firma",
      externalRef: "e1",
      evidencePath: "p",
    }).catch((e: unknown) => e);
    expect((err as { constraint?: string }).constraint).toBe("consents_kind_external_ref_uidx");
  });
});

describe("SupabaseAdapter e-sign envelope record", () => {
  const RECORD = {
    provider: "firma", envelopeId: "env_1", kind: "C3_revenue_split", productId: "p1", signerId: "u1", textVersion: "v0.4", providerMode: "test",
  } as const;
  const ROW = { kind: "C3_revenue_split", product_id: "p1", signer_id: "u1", text_version: "v0.4", provider_mode: "test" };
  const steps: unknown[][] = [];

  function adapterAnswering(answer: { data?: unknown; error: { message: string } | null }) {
    const chain: Record<string, unknown> = {};
    for (const step of ["from", "select", "eq"]) chain[step] = (...args: unknown[]) => (steps.push([step, ...args]), chain);
    for (const last of ["insert", "limit"]) chain[last] = async (...args: unknown[]) => (steps.push([last, ...args]), answer);
    createClientMock.mockReturnValue(chain);
    return new SupabaseAdapter();
  }

  beforeEach(() => {
    steps.length = 0;
    vi.stubEnv("SUPABASE_URL", "https://example.supabase.co");
    vi.stubEnv("SUPABASE_SECRET_KEY", "secret");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    createClientMock.mockReset();
  });

  it("stores every fact of the envelope", async () => {
    await adapterAnswering({ error: null }).saveEnvelope(RECORD);
    expect(steps).toEqual([["from", "esign_envelopes"], ["insert", { provider: "firma", envelope_id: "env_1", ...ROW }]]);
  });

  it("throws when the envelope is not stored", async () => {
    await expect(adapterAnswering({ error: { message: "refused" } }).saveEnvelope(RECORD)).rejects.toThrow("Failed to record e-sign envelope env_1: refused");
  });

  it("reads back the same record, by provider and envelope", async () => {
    await expect(adapterAnswering({ data: [ROW], error: null }).findEnvelope("firma", "env_1")).resolves.toEqual(RECORD);
    expect(steps.filter(([step]) => step === "eq")).toEqual([["eq", "provider", "firma"], ["eq", "envelope_id", "env_1"]]);
  });

  it("answers null only for an empty list", async () => {
    await expect(adapterAnswering({ data: [], error: null }).findEnvelope("firma", "env_1")).resolves.toBeNull();
    await expect(adapterAnswering({ data: null, error: null }).findEnvelope("firma", "env_1")).rejects.toThrow("neither rows nor an error");
    await expect(adapterAnswering({ data: null, error: { message: "down" } }).findEnvelope("firma", "env_1")).rejects.toThrow("down");
  });
});
