// GET /creator/consents/agreement: who gets which file, and what everybody else is told (ADR 0121).
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const h = vi.hoisted(() => ({ session: vi.fn(), product: vi.fn(), read: vi.fn(), capture: vi.fn(), consents: vi.fn(), filters: [] as unknown[][] }));
vi.mock("@sentry/nextjs", () => ({ captureException: h.capture }));
vi.mock("../../../../../src/lib/supabase-server", () => ({ getVerifiedPortalSession: h.session }));
vi.mock("../../../../../src/lib/creator-product", () => ({ resolveCreatorProduct: h.product }));
vi.mock("../../../../../../src/use_cases/keep_signed_agreements", () => ({ readSignedAgreement: h.read }));
vi.mock("../../../../../../src/adapters/database/supabase.adapter", () => ({ SupabaseAdapter: class {} }));
import { GET } from "../route";

const PDF = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d]);
const ROW = { evidence_path: "user/env.pdf", document_sha256: "a".repeat(64) };
const get = (query = "?product=p1") => GET(new NextRequest(`https://site.example.test/creator/consents/agreement${query}`));

const query = {
  select: () => query,
  eq: (...args: unknown[]) => (h.filters.push(args), query),
  order: (...args: unknown[]) => (h.filters.push(["order", ...args]), query),
  limit: () => h.consents(),
};

beforeEach(() => {
  vi.resetAllMocks();
  h.filters.length = 0;
  vi.spyOn(console, "error").mockImplementation(() => {});
  h.session.mockResolvedValue({ supabase: { from: () => query } });
  h.product.mockResolvedValue({ product: { id: "p1" }, error: null });
  h.consents.mockResolvedValue({ data: [ROW], error: null });
  h.read.mockResolvedValue(PDF);
});

describe("GET /creator/consents/agreement", () => {
  it("gives the newest signed agreement of this book as a file that nobody keeps on the way", async () => {
    const res = await get();
    expect(res.status).toBe(200);
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(PDF);
    expect(res.headers.get("content-type")).toBe("application/pdf");
    expect(res.headers.get("content-disposition")).toContain("attachment");
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    expect(h.product.mock.calls[0]![2]).toBe("p1");
    expect(h.filters).toEqual([["kind", "C3_revenue_split"], ["decision", "given"], ["product_id", "p1"], ["order", "signed_at", { ascending: false }], ["order", "id", { ascending: false }]]);
    expect(h.read.mock.calls[0]![0]).toEqual({ path: ROW.evidence_path, sha256: ROW.document_sha256 });
    expect(h.capture).not.toHaveBeenCalled();
  });

  it("without a session it goes to sign-in and reads nothing", async () => {
    h.session.mockResolvedValue(null);
    const res = await get();
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("https://site.example.test/creator/signin");
    expect(h.product).not.toHaveBeenCalled();
  });

  it.each([
    ["a book of somebody else, or none", () => h.product.mockResolvedValue({ product: null, error: null, choices: [] }), 404],
    ["nothing signed yet", () => h.consents.mockResolvedValue({ data: [], error: null }), 404],
    ["the books cannot be read", () => h.product.mockResolvedValue({ product: null, error: new Error("down") }), 503],
    ["the consents cannot be read", () => h.consents.mockResolvedValue({ data: null, error: { message: "down" } }), 503],
    ["neither rows nor an error", () => h.consents.mockResolvedValue({ data: null, error: null }), 503],
    ["a signature without a file", () => h.consents.mockResolvedValue({ data: [{ ...ROW, evidence_path: null }], error: null }), 503],
    ["no store has the signed PDF", () => h.read.mockResolvedValue(null), 503],
    ["something throws", () => h.read.mockRejectedValue(new Error("boom")), 503],
  ])("%s", async (_name, arrange, status) => {
    arrange();
    const res = await get();
    expect(res.status).toBe(status);
    expect(res.headers.get("content-type")).toContain("text/plain");
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    expect(await res.text()).not.toContain("user/env.pdf");
    expect(h.capture).toHaveBeenCalledTimes(status === 503 ? 1 : 0);
  });
});
