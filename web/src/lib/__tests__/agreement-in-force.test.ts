import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ admin: vi.fn(), rpc: vi.fn(), report: vi.fn() }));
vi.mock("@sentry/nextjs", () => ({ captureMessage: h.report }));
vi.mock("../../../../payments/src/supabase_admin", () => ({ getSupabaseAdmin: h.admin }));
import { readAgreement } from "../agreement-in-force";
import { resetDownloadReportThrottle } from "../download-faults";

beforeEach(() => {
  vi.resetAllMocks();
  resetDownloadReportThrottle();
  vi.spyOn(console, "error").mockImplementation(() => {});
  h.admin.mockResolvedValue({ rpc: h.rpc });
});

describe("readAgreement", () => {
  it("asks nothing when no signature is on record", async () => {
    await expect(readAgreement(false, "cr1", "p1")).resolves.toEqual({ agreement: "none", error: null });
    expect(h.admin).not.toHaveBeenCalled();
  });

  it.each([
    ["accepted", "signed", 0],
    ["revenue agreement (C3) was signed in test mode", "not_in_force", 0],
    ["revenue agreement (C3) has no recorded envelope", "not_in_force", 1],
    ["revenue agreement (C3) has no recorded share", "not_in_force", 1],
    ["revenue agreement (C3) is not the one recorded for this book", "not_in_force", 1],
    ["creator terms do not match the signed revenue agreement (C3)", "not_in_force", 1],
  ])("the database rule says %j: %s, reports sent: %i", async (data, agreement, reports) => {
    h.rpc.mockResolvedValue({ data, error: null });
    await expect(readAgreement(true, "cr1", "p1")).resolves.toEqual({ agreement, error: null });
    expect(h.rpc).toHaveBeenCalledExactlyOnceWith("revenue_agreement_state", { p_creator_id: "cr1", p_product_id: "p1" });
    expect(h.report).toHaveBeenCalledTimes(reports);
    if (reports) expect(h.report).toHaveBeenCalledWith(data, expect.objectContaining({ level: "error", extra: { creatorId: "cr1", productId: "p1", suppressed: 0 } }));
  });

  it("reports a broken record once for each book, not on every page load", async () => {
    h.rpc.mockResolvedValue({ data: "revenue agreement (C3) has no recorded envelope", error: null });
    for (const book of ["p1", "p1", "p2"]) expect((await readAgreement(true, "cr1", book)).agreement).toBe("not_in_force");
    expect(h.report.mock.calls.map(([, context]) => context.extra.productId)).toEqual(["p1", "p2"]);
  });

  it.each([
    ["the rule cannot be asked", () => h.rpc.mockResolvedValue({ data: null, error: { message: "down" } }), "down"],
    ["the call breaks", () => h.rpc.mockRejectedValue(new Error("broken")), "broken"],
    ["there is no answer", () => h.rpc.mockResolvedValue({ data: null, error: null }), "gave no known answer"],
    ["the answer is blank", () => h.rpc.mockResolvedValue({ data: " ", error: null }), "gave no known answer"],
    ["the answer is a new one", () => h.rpc.mockResolvedValue({ data: "pending", error: null }), 'no known answer: "pending"'],
    ["the server key is not set", () => h.admin.mockResolvedValue(null), "is not set"],
  ])("gives the error and never 'signed' when %s", async (_case, arrange, message) => {
    arrange();
    const read = await readAgreement(true, "cr1", "p1");
    expect(read.agreement).toBe("none");
    expect(read.error).toBeInstanceOf(Error);
    expect(read.error?.message).toContain(message);
  });
});
