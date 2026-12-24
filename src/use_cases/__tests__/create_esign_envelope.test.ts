import { describe, it, expect, vi, beforeEach } from "vitest";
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

import { SignerNameUnavailableError } from "../../domain/esign/signer_name_unavailable.ts";
import { createEsignEnvelopeUseCase } from "../create_esign_envelope.ts";

describe("createEsignEnvelopeUseCase — unconfigured Supabase admin client guard", () => {
  const settingsRegistry: SettingsRegistryPort = {
    getPortalSettings: vi.fn().mockResolvedValue({
      esign: {
        strategy: { mode: "2d", distribution: [{ provider: "firma", weight: 100 }], fallbacks: [] },
        revenueSplitDocumentPath: "agreements/revenue_split.pdf",
        signerNameReadAttempts: 3,
      },
      payments: {
        checkoutStrategy: { mode: "single", distribution: [{ provider: "paddle", weight: 100 }], fallbacks: [] },
      },
    }),
  };

  beforeEach(() => {
    vi.clearAllMocks();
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
        settingsRegistry
      )
    ).rejects.toThrow(/service-role Supabase client unconfigured/);

    expect(mockCreateEnvelope).not.toHaveBeenCalled();
    expect(reportFault).toHaveBeenCalledTimes(1);
  });

  type Read = { data: { typed_name: string | null }[] | null; error: { message: string } | null } | Error;
  const signed = (typed_name: string | null): Read => ({ data: [{ typed_name }], error: null });
  const down: Read = { data: null, error: { message: "read down" } };
  const create = (reads: Read[]) => {
    const limit = vi.fn(async () => {
      const next = reads.shift();
      if (next === undefined) throw new Error("the test ran out of answers");
      if (next instanceof Error) throw next;
      return next;
    });
    const query = { select: () => query, eq: () => query, order: () => query, limit };
    mockGetSupabaseAdmin.mockResolvedValue({ from: () => query });
    const run = createEsignEnvelopeUseCase(
      { productId: "prod_1", userId: "user_1", userEmail: "creator@example.com", hostUrl: "https://expanpress.com" },
      settingsRegistry,
    );
    return { run, limit };
  };

  it.each([
    ["the first read", [signed(" Jane Example ")], []],
    ["the third read, after a refused and a broken one", [down, new Error("socket closed"), signed("Jane Example")], ["attempt 1 of 3: read down", "attempt 2 of 3: socket closed"]],
  ] as [string, Read[], string[]][])("puts the name typed on C1 on the agreement, from %s", async (_case, reads, logged) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await create(reads).run;
    expect(warn.mock.calls.map(([line]) => String(line).split("failed, ")[1])).toEqual(logged);
    warn.mockRestore();
    expect(mockCreateEnvelope).toHaveBeenCalledWith(expect.objectContaining({
      signers: [{ email: "creator@example.com", name: "Jane Example" }],
      metadata: expect.objectContaining({ creatorName: "Jane Example" }),
    }));
    expect(reportFault).not.toHaveBeenCalled();
  });

  it.each([
    ["every read fails", [down, down, down], 3],
    ["no C1 is found", [{ data: [], error: null }], 1],
    ["C1 holds no name", [signed(null)], 1],
    ["C1 holds one word", [signed("Jane")], 1],
  ] as [string, Read[], number][])("sends nothing and reports once when %s", async (_case, reads, readCount) => {
    const { run, limit } = create(reads);
    await expect(run).rejects.toBeInstanceOf(SignerNameUnavailableError);
    expect(limit).toHaveBeenCalledTimes(readCount);
    expect(mockCreateEnvelope).not.toHaveBeenCalled();
    expect(reportFault).toHaveBeenCalledTimes(1);
    expect(reportFault).toHaveBeenCalledWith(expect.any(SignerNameUnavailableError), { area: "esign.prepare", level: "error" });
  });

  // Every order of three reads: refused, broken, a full name, a single word. More than pairwise, so this area needs no PICT model.
  it("sends the first name it can read, or sends nothing and reports once, in all 64 orders of three reads", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const answers = { refused: () => down, broken: () => new Error("socket closed"), full: () => signed("Jane Example"), single: () => signed("Jane") };
    const kinds = Object.keys(answers) as (keyof typeof answers)[];
    for (const order of kinds.flatMap((a) => kinds.flatMap((b) => kinds.map((c) => [a, b, c])))) {
      vi.clearAllMocks();
      const answered = order.find((kind) => kind === "full" || kind === "single");
      const outcome = await create(order.map((kind) => answers[kind]())).run.then(() => "sent", (err: unknown) => err);
      if (answered === "full") expect(outcome, order.join()).toBe("sent");
      else expect(outcome, order.join()).toBeInstanceOf(SignerNameUnavailableError);
      expect(mockCreateEnvelope, order.join()).toHaveBeenCalledTimes(answered === "full" ? 1 : 0);
      expect(reportFault, order.join()).toHaveBeenCalledTimes(answered === "full" ? 0 : 1);
    }
    vi.mocked(console.warn).mockRestore();
  });

  it("does not report a provider failure, because the e-sign router already did", async () => {
    mockCreateEnvelope.mockRejectedValueOnce(new Error("provider down"));
    await expect(create([signed("Jane Example")]).run).rejects.toThrow("provider down");
    expect(reportFault).not.toHaveBeenCalled();
  });
});
