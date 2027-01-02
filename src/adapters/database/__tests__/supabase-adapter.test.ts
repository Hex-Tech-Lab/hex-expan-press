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
import { ESIGN_CONFIG } from "../../../config/esign";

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
    ).rejects.toThrow("SUPABASE_URL or SUPABASE_SECRET_KEY is not set");
    expect(createClientMock).not.toHaveBeenCalled();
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
  const SENT = { documentSha256: "a".repeat(64), creatorSplitPct: 50 };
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
    await adapterAnswering({ error: null }).saveEnvelope({ ...RECORD, ...SENT });
    expect(steps).toEqual([["from", "esign_envelopes"], ["insert", { provider: "firma", envelope_id: "env_1", ...ROW, document_sha256: SENT.documentSha256, creator_split_pct: 50 }]]);
  });

  it("throws when the envelope is not stored", async () => {
    await expect(adapterAnswering({ error: { message: "refused" } }).saveEnvelope({ ...RECORD, ...SENT })).rejects.toThrow("Failed to record e-sign envelope env_1: refused");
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

  const AGREEMENT = { document_path: "legal-docs/agreements/a.pdf", document_sha256: "a".repeat(64), document_title: "Creator Publishing Agreement", creator_split_pct: 50 };

  it.each([50, "50.00"])("reads the agreement recorded for a book, the share given as %j, and null when there is none", async (creator_split_pct) => {
    await expect(adapterAnswering({ data: [{ ...AGREEMENT, creator_split_pct }], error: null }).readAgreement("p1")).resolves.toEqual({
      documentPath: AGREEMENT.document_path, documentSha256: AGREEMENT.document_sha256, title: AGREEMENT.document_title, creatorSplitPct: 50,
    });
    expect(steps).toContainEqual(["eq", "product_id", "p1"]);
    await expect(adapterAnswering({ data: [], error: null }).readAgreement("p1")).resolves.toBeNull();
  });

  it.each([
    ["the read fails", { data: null, error: { message: "down" } }, "down"],
    ["nothing comes back", { data: null, error: null }, "neither rows nor an error"],
    ["the share is missing", { data: [{ ...AGREEMENT, creator_split_pct: null }], error: null }, "not usable"],
    ["the share is no number", { data: [{ ...AGREEMENT, creator_split_pct: "" }], error: null }, "not usable"],
    ["the share is above 100", { data: [{ ...AGREEMENT, creator_split_pct: "100.01" }], error: null }, "not usable"],
    ["the share is 0", { data: [{ ...AGREEMENT, creator_split_pct: 0 }], error: null }, "not usable"],
    ["the SHA-256 is none", { data: [{ ...AGREEMENT, document_sha256: "x" }], error: null }, "not usable"],
  ])("throws when %s", async (_case, answer, text) => {
    await expect(adapterAnswering(answer).readAgreement("p1")).rejects.toThrow(text);
  });
});

describe("SupabaseAdapter listEnvelopesWithoutConsent", () => {
  type Answer = { data: unknown; error: { message: string } | null };
  const env = (id: string) => ({ provider: "firma", envelope_id: id, kind: "C3_revenue_split", provider_mode: "live" });
  const signed = (id: string, kind = "C3_revenue_split") => ({ kind, external_ref: id });
  const ranges: number[][] = [];
  const signals: AbortSignal[] = [];
  const signal = new AbortController().signal;
  const page = (name: string) => Array.from({ length: ESIGN_CONFIG.reconcile_page_size }, (_, i) => `${name}${i}`);

  function adapterAnswering(answers: Answer[]) {
    ranges.length = 0;
    signals.length = 0;
    const chain: Record<string, unknown> = {};
    for (const step of ["from", "select", "gte", "order"]) chain[step] = () => chain;
    const answer = () => ({ abortSignal: async (given: AbortSignal) => (signals.push(given), answers.shift()) });
    chain.range = (...args: number[]) => (ranges.push(args), answer());
    chain.in = answer;
    createClientMock.mockReturnValue(chain);
    return new SupabaseAdapter();
  }
  const rows = (data: unknown): Answer => ({ data, error: null });
  const list = (answers: Answer[]) => adapterAnswering(answers).listEnvelopesWithoutConsent(new Date(0), signal);

  beforeEach(() => {
    vi.stubEnv("SUPABASE_URL", "https://example.supabase.co");
    vi.stubEnv("SUPABASE_SECRET_KEY", "secret");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    createClientMock.mockReset();
  });

  it("leaves out signed envelopes and reads every page, each under the caller's deadline", async () => {
    const size = ESIGN_CONFIG.reconcile_page_size;
    const found = await list([rows(page("a").map(env)), rows(page("a").map((id) => signed(id))), rows(page("b").map(env)), rows([]), rows([env("c")]), rows([])]);
    expect(found.map((e) => e.envelopeId)).toEqual([...page("b"), "c"]);
    expect(found.at(-1)).toEqual({ provider: "firma", envelopeId: "c", providerMode: "live" });
    expect(ranges).toEqual([[0, size - 1], [size, 2 * size - 1], [2 * size, 3 * size - 1]]);
    expect(signals).toEqual(Array(6).fill(signal));
  });

  it("a consent of another kind with the same reference does not count", async () => {
    await expect(list([rows([env("a")]), rows([signed("a", "C1_data_accuracy")])])).resolves.toHaveLength(1);
  });

  it("ends on a short page and on an empty one", async () => {
    await expect(list([rows([env("a"), env("b")]), rows([])])).resolves.toHaveLength(2);
    await expect(list([rows([])])).resolves.toEqual([]);
  });

  it.each([
    ["the envelopes cannot be read", [{ data: null, error: { message: "down" } }]],
    ["the envelopes come back empty-handed", [rows(null)]],
    ["the consents cannot be read", [rows([env("a")]), { data: null, error: { message: "down" } }]],
    ["the consents come back empty-handed", [rows([env("a")]), rows(null)]],
  ])("throws when %s", async (_name, answers) => {
    await expect(list(answers as Answer[])).rejects.toThrow(/Failed to list/);
  });
});

describe("SupabaseAdapter signed agreements (ADR 0121)", () => {
  const calls: unknown[][] = [];
  const pages: unknown[] = [];
  const download = vi.fn();
  const query: Record<string, unknown> = {};
  for (const name of ["select", "eq", "not", "order", "range"]) query[name] = (...args: unknown[]) => (calls.push([name, ...args]), query);
  query.abortSignal = async (signal: AbortSignal) => (calls.push(["abortSignal", signal]), pages.shift());

  beforeEach(() => {
    calls.length = 0;
    pages.length = 0;
    download.mockReset();
    vi.stubEnv("SUPABASE_URL", "https://example.supabase.co");
    vi.stubEnv("SUPABASE_SECRET_KEY", "secret");
    createClientMock.mockReset().mockReturnValue({ from: () => query, storage: { from: () => ({ download }) } });
  });
  afterEach(() => vi.unstubAllEnvs());

  it("lists every given agreement with a file, over all pages", async () => {
    const row = (i: number) => ({ evidence_path: `u/${i}.pdf`, document_sha256: `s${i}` });
    const size = ESIGN_CONFIG.reconcile_page_size;
    pages.push({ data: Array.from({ length: size }, (_, i) => row(i)), error: null }, { data: [row(size)], error: null });
    const signal = AbortSignal.timeout(1000);
    const found = await new SupabaseAdapter().listSignedAgreements(signal);
    expect(calls.filter(([name]) => name === "abortSignal").map(([, given]) => given)).toEqual([signal, signal]);
    expect(found).toHaveLength(size + 1);
    expect(found[size]).toEqual({ path: `u/${size}.pdf`, sha256: `s${size}` });
    expect(calls).toContainEqual(["eq", "decision", "given"]);
    expect(calls).toContainEqual(["not", "evidence_path", "is", null]);
    expect(calls.filter(([name]) => name === "range")).toEqual([["range", 0, size - 1], ["range", size, 2 * size - 1]]);
  });

  it.each([{ data: null, error: { message: "down" } }, { data: null, error: null }])("a list or a file that cannot be read is a fault: %o", async (answer) => {
    pages.push(answer);
    download.mockResolvedValue(answer);
    await expect(new SupabaseAdapter().listSignedAgreements(AbortSignal.timeout(1000))).rejects.toThrow("Failed to list signed agreements");
    await expect(new SupabaseAdapter().readAgreementFile("u/1.pdf")).rejects.toThrow("Failed to read the signed agreement u/1.pdf");
  });

  it("reads the bytes of a file", async () => {
    download.mockResolvedValue({ data: new Blob([new Uint8Array([5, 6])]), error: null });
    const limit = vi.spyOn(AbortSignal, "timeout");
    await expect(new SupabaseAdapter().readAgreementFile("u/1.pdf")).resolves.toEqual(new Uint8Array([5, 6]));
    expect(limit).toHaveBeenCalledExactlyOnceWith(ESIGN_CONFIG.storage_fetch_timeout_ms);
    expect(download).toHaveBeenCalledExactlyOnceWith("u/1.pdf", undefined, { signal: limit.mock.results[0]!.value });
    limit.mockRestore();
  });
});
