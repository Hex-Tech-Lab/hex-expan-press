import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { CreateEnvelopeCommand } from "../../domain/esign/esign.port.ts";
import type { SettingsRegistryPort } from "../../domain/settings/settings.port.ts";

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

const reportFault = vi.hoisted(() => vi.fn());
vi.mock("../../infrastructure/fault_reporter.ts", () => ({ reportPaymentFault: reportFault }));

import { AgreementNotReadyError } from "../../domain/esign/agreement_not_ready.ts";
import { SignerEmailUnavailableError } from "../../domain/esign/signer_email_unavailable.ts";
import { SignerNameUnavailableError } from "../../domain/esign/signer_name_unavailable.ts";
import { createEsignEnvelopeUseCase } from "../create_esign_envelope.ts";

describe("createEsignEnvelopeUseCase — unconfigured Supabase admin client guard", () => {
  const settingsRegistry: SettingsRegistryPort = {
    getPortalSettings: vi.fn().mockResolvedValue({
      esign: {
        strategy: { mode: "2d", distribution: [{ provider: "firma", weight: 100 }], fallbacks: [] },
        signerNameReadAttempts: 3,
      },
      payments: {
        checkoutStrategy: { mode: "single", distribution: [{ provider: "paddle", weight: 100 }], fallbacks: [] },
      },
    }),
  };

  const AGREEMENT = { documentPath: "legal-docs/agreements/a.pdf", documentSha256: "a".repeat(64), title: "Creator Publishing Agreement", creatorSplitPct: 50 };
  const readAgreement = vi.fn();
  const envelopes = { readAgreement, saveEnvelope: vi.fn(async () => undefined), findEnvelope: vi.fn(async () => null), listUnsigned: vi.fn(async () => []), listEnvelopesWithoutConsent: vi.fn(async () => []) };

  afterEach(() => vi.restoreAllMocks());

  beforeEach(() => {
    vi.clearAllMocks();
    readAgreement.mockResolvedValue(AGREEMENT);
    mockCreateEnvelope.mockResolvedValue({
      envelopeId: "env_fallback",
      signUrl: "https://app.firma.test/signing/fallback",
    });
  });

  it("throws when getSupabaseAdmin() returns null and does not silently succeed", async () => {
    mockGetSupabaseAdmin.mockResolvedValueOnce(null);

    await expect(
      createEsignEnvelopeUseCase(
        {
          productId: "prod_1",
          userId: "user_1",
          userEmail: "creator@example.com",
          hostUrl: "https://expanpress.com",
        },
        settingsRegistry,
        envelopes,
      )
    ).rejects.toThrow(/service-role Supabase client unconfigured/);

    expect(mockCreateEnvelope).not.toHaveBeenCalled();
    expect(reportFault).toHaveBeenCalledTimes(1);
  });

  type Row = { id: string; kind: string; decision: string; product_id: string; supersedes: string | null; supersedes_ids: string[] | null; typed_name: string | null; signed_by: string };
  type Read = { data: Row[] | null; error: { message: string } | null } | Error;
  const c1 = (id: string, typed_name: string | null, decision = "given", signed_by = "user_1", replaces: string[] = []): Row => ({
    id, kind: "C1_data_accuracy", decision, product_id: "prod_1", supersedes: replaces[0] ?? null, supersedes_ids: replaces, typed_name, signed_by,
  });
  const rows = (...data: Row[]): Read => ({ data, error: null });
  const signed = (typed_name: string | null, decision = "given", signed_by = "user_1"): Read => rows(c1("c1", typed_name, decision, signed_by));
  const down: Read = { data: null, error: { message: "read down" } };
  const create = (reads: Read[], attempts?: number) => {
    const limit = vi.fn(async () => {
      const next = reads.shift();
      if (next === undefined) throw new Error("the test ran out of answers");
      if (next instanceof Error) throw next;
      return next;
    });
    const steps: unknown[][] = [];
    const step = (name: string) => (...args: unknown[]) => {
      steps.push([name, ...args]);
      return query;
    };
    const query = { select: step("select"), eq: step("eq"), order: step("order"), limit };
    const getUserById = vi.fn(async () => ({ data: { user: { user_metadata: { name: "Profile Name" } } }, error: null }));
    mockGetSupabaseAdmin.mockResolvedValue({ from: step("from"), auth: { admin: { getUserById } } });
    const registry: SettingsRegistryPort = attempts === undefined ? settingsRegistry : {
      getPortalSettings: async () => {
        const settings = await settingsRegistry.getPortalSettings();
        return { ...settings, esign: { ...settings.esign, signerNameReadAttempts: attempts } };
      },
    };
    const run = createEsignEnvelopeUseCase(
      { productId: "prod_1", userId: "user_1", userEmail: "creator@example.com", hostUrl: "https://expanpress.com" },
      registry,
      envelopes,
    );
    return { run, limit, steps, getUserById };
  };

  it.each([
    ["the first read", [signed(" Jane Example ")], []],
    ["the third read, after a refused and a broken one", [down, new Error("socket closed"), signed("Jane Example")], ["attempt 1 of 3: read down", "attempt 2 of 3: socket closed"]],
  ] as [string, Read[], string[]][])("puts the name typed on C1 on the agreement, from %s", async (_case, reads, logged) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await create(reads).run;
    expect(warn.mock.calls.map(([line]) => String(line).split("failed, ")[1])).toEqual(logged);
    expect(mockCreateEnvelope).toHaveBeenCalledWith(expect.objectContaining({
      signers: [{ email: "creator@example.com", name: "Jane Example" }],
      title: "Creator Publishing Agreement — Jane Example",
      agreementPath: AGREEMENT.documentPath,
      agreementSha256: AGREEMENT.documentSha256,
    }));
    expect(reportFault.mock.calls).toEqual(logged.length === 0 ? [] : [
      [expect.objectContaining({ message: "the signer's name was read only at attempt 3 of 3", cause: expect.any(Error) }), { area: "esign.prepare", level: "warning" }],
    ]);
  });

  it.each([
    ["no agreement is recorded for the book", () => readAgreement.mockResolvedValue(null), AgreementNotReadyError],
    ["the agreement cannot be read", () => readAgreement.mockRejectedValue(new Error("down")), Error],
  ])("sends nothing and reports it when %s", async (_case, arrange, kind) => {
    arrange();
    await expect(create([signed("Jane Example")]).run).rejects.toBeInstanceOf(kind);
    expect(mockCreateEnvelope).not.toHaveBeenCalled();
    expect(reportFault.mock.calls).toEqual([[expect.any(Error), { area: "esign.prepare", level: "error" }]]);
  });

  it.each(["", "creator", "creator@", "a@example.com, b@example.com"])("sends nothing and reports it when the account's email is %j", async (userEmail) => {
    await expect(createEsignEnvelopeUseCase(
      { productId: "prod_1", userId: "user_1", userEmail, hostUrl: "https://expanpress.com" },
      settingsRegistry,
      envelopes,
    )).rejects.toBeInstanceOf(SignerEmailUnavailableError);
    for (const step of [settingsRegistry.getPortalSettings, mockGetSupabaseAdmin, mockCreateEnvelope]) expect(step).not.toHaveBeenCalled();
    expect(reportFault.mock.calls).toEqual([[expect.any(Error), { area: "esign.prepare", level: "error" }]]);
  });

  it.each([
    ["every read fails", [down, down, down], 3, "unreadable"],
    ["nobody signed a C1", [{ data: [], error: null }], 1, "missing"],
    ["another person confirmed", [signed("Joe Partner", "given", "user_2")], 1, "other_person"],
    // The rows come in any order, and no time is asked: only what replaces what counts.
    ["another person confirmed again after this one", [rows(c1("a", "Jane Example"), c1("b", "Joe Partner", "given", "user_2", ["a"]))], 1, "other_person"],
    ["the same, the other way round in the list", [rows(c1("b", "Joe Partner", "given", "user_2", ["a"]), c1("a", "Jane Example"))], 1, "other_person"],
    ["another person refused after this one had confirmed", [rows(c1("a", "Jane Example"), c1("b", "Joe Partner", "refused", "user_2", ["a"]))], 1, "missing"],
    ["two confirmations stand side by side", [rows(c1("a", "Jane Example"), c1("b", "Joe Partner", "given", "user_2"))], 1, "missing"],
    ["the list may be cut", [rows(...Array.from({ length: 500 }, (_, i) => c1(`x${i}`, "Jane Example"))), down, down], 3, "unreadable"],
    ["C1 holds no name", [signed(null)], 1, "missing"],
    ["C1 holds one word", [signed("Jane")], 1, "missing"],
    ["C1 holds two words that are no name", [signed("Jane 123")], 1, "missing"],
    ["the latest C1 is a refusal", [signed("Jane Example", "refused")], 1, "missing"],
    ["no read returns rows or an error", [{ data: null, error: null }, { data: null, error: null }, { data: null, error: null }], 3, "unreadable"],
  ] as [string, Read[], number, string][])("sends nothing and reports once when %s", async (_case, reads, readCount, reason) => {
    const { run, limit } = create(reads);
    const failure = await run.catch((err: unknown) => err);
    expect(failure).toBeInstanceOf(SignerNameUnavailableError);
    expect(failure).toMatchObject({ reason });
    expect(limit).toHaveBeenCalledTimes(readCount);
    expect(mockCreateEnvelope).not.toHaveBeenCalled();
    expect(reportFault).toHaveBeenCalledTimes(1);
    expect(reportFault).toHaveBeenCalledWith(expect.any(SignerNameUnavailableError), { area: "esign.prepare", level: "error" });
  });

  // Every order of six read results, for one, two and three attempts (6 + 36 + 216). Complete for these results, so this area needs no PICT model.
  it("sends the first name it can read, or nothing, and reports each trouble once, in all 258 orders of reads", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const answers = {
      refused: () => down,
      broken: () => new Error("socket closed"),
      full: () => signed("Jane Example"),
      single: () => signed("Jane"),
      unnamed: () => signed(null),
      absent: (): Read => ({ data: [], error: null }),
    };
    const kinds = Object.keys(answers) as (keyof typeof answers)[];
    const longer = (orders: (typeof kinds)[]) => orders.flatMap((order) => kinds.map((kind) => [...order, kind]));
    const one = longer([[]]);
    const two = longer(one);
    const orders = [...one, ...two, ...longer(two)];
    expect(orders).toHaveLength(258);
    for (const order of orders) {
      vi.clearAllMocks();
      readAgreement.mockResolvedValue(AGREEMENT);
      const answeredAt = order.findIndex((kind) => kind !== "refused" && kind !== "broken");
      const sent = order[answeredAt] === "full";
      const { run, limit } = create(order.map((kind) => answers[kind]()), order.length);
      const outcome = await run.then(() => "sent", (err: unknown) => err);
      if (sent) expect(outcome, order.join()).toBe("sent");
      else expect(outcome, order.join()).toBeInstanceOf(SignerNameUnavailableError);
      expect(limit, order.join()).toHaveBeenCalledTimes(answeredAt === -1 ? order.length : answeredAt + 1);
      expect(mockCreateEnvelope, order.join()).toHaveBeenCalledTimes(sent ? 1 : 0);
      const levels = reportFault.mock.calls.map(([, context]) => (context as { level: string }).level);
      expect(levels, order.join()).toEqual(!sent ? ["error"] : answeredAt > 0 ? ["warning"] : []);
      const failedReads = answeredAt === -1 ? order : order.slice(0, answeredAt);
      const cause = (reportFault.mock.calls[0]?.[0] as Error | undefined)?.cause as Error | undefined;
      expect(cause?.message, order.join()).toBe({ refused: "read down", broken: "socket closed" }[failedReads.at(-1) as string]);
    }
  });

  it("the person who confirmed again after somebody else signs, under the name typed then", async () => {
    await create([rows(c1("a", "Joe Partner", "given", "user_2"), c1("b", "Jane New-Name", "given", "user_1", ["a"]))]).run;
    expect(mockCreateEnvelope).toHaveBeenCalledWith(expect.objectContaining({ signers: [{ email: "creator@example.com", name: "Jane New-Name" }] }));
  });

  it("reads every C1 of this book, whoever signed it", async () => {
    const { run, steps } = create([signed("Jane Example")]);
    await run;
    expect(steps).toEqual([
      ["from", "consents"],
      ["select", "id, kind, decision, product_id, supersedes, supersedes_ids, typed_name, signed_by"],
      ["eq", "product_id", "prod_1"],
      ["eq", "kind", "C1_data_accuracy"],
    ]);
  });

  it("never asks for the sign-in profile's name, although it holds a full one", async () => {
    const { run, getUserById } = create([signed("Jane")]);
    await expect(run).rejects.toBeInstanceOf(SignerNameUnavailableError);
    expect(getUserById).not.toHaveBeenCalled();
    expect(mockCreateEnvelope).not.toHaveBeenCalled();
  });

  it.each([["an Error", new Error("settings down")], ["a plain text", "settings down"]])("reports a settings read that throws %s once, as an Error, and reads no name", async (_case, thrown) => {
    vi.mocked(settingsRegistry.getPortalSettings).mockRejectedValueOnce(thrown);
    const { run, limit } = create([signed("Jane Example")]);
    await expect(run).rejects.toThrow("settings down");
    expect(limit).not.toHaveBeenCalled();
    expect(reportFault).toHaveBeenCalledTimes(1);
    const [reported, context] = reportFault.mock.calls[0] as [Error, unknown];
    expect([reported.message, reported.cause, context]).toEqual(["settings down", thrown instanceof Error ? undefined : thrown, { area: "esign.prepare", level: "error" }]);
  });

  it.each([0, -1, 2.5, Number.NaN])("reports a wrong number of attempts (%s) as a setup fault, not as a missing name", async (signerNameReadAttempts) => {
    const failure = await create([signed("Jane Example")], signerNameReadAttempts).run.catch((err: unknown) => err);
    expect(failure).toMatchObject({ message: expect.stringContaining("signerNameReadAttempts") });
    expect(failure).not.toBeInstanceOf(SignerNameUnavailableError);
    expect(mockCreateEnvelope).not.toHaveBeenCalled();
    expect(reportFault).toHaveBeenCalledTimes(1);
  });

  it("does not report a provider failure, because the e-sign router already did", async () => {
    mockCreateEnvelope.mockRejectedValueOnce(new Error("provider down"));
    await expect(create([signed("Jane Example")]).run).rejects.toThrow("provider down");
    expect(reportFault).not.toHaveBeenCalled();
  });

  it("records the draft with this book, this person, the wording shown, the PDF and the share in it, and the key mode, and lets a failed save stop the send", async () => {
    await create([signed("Jane Example")]).run;
    const { recordBeforeSend } = mockCreateEnvelope.mock.calls[0][0] as CreateEnvelopeCommand;
    expect(envelopes.saveEnvelope).not.toHaveBeenCalled();
    await recordBeforeSend({ provider: "firma", envelopeId: "env_1", providerMode: "test" });
    expect(envelopes.saveEnvelope).toHaveBeenCalledWith({
      provider: "firma", envelopeId: "env_1", providerMode: "test", kind: "C3_revenue_split", productId: "prod_1", signerId: "user_1", textVersion: expect.stringMatching(/^v\d+(\.\d+)*$/),
      documentSha256: AGREEMENT.documentSha256, creatorSplitPct: 50,
    });
    expect(readAgreement).toHaveBeenCalledExactlyOnceWith("prod_1");
    envelopes.saveEnvelope.mockRejectedValueOnce(new Error("insert refused"));
    await expect(recordBeforeSend({ provider: "firma", envelopeId: "env_2", providerMode: "test" })).rejects.toThrow("insert refused");
  });
});
