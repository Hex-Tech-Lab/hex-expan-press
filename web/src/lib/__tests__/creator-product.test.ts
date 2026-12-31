import { describe, it, expect, vi, beforeEach } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { GLOBAL } from "../../../../payments/src/settings_registry";
import { resolveCreatorProduct } from "../creator-product";
import { startPublisherAgreementAction } from "../../../app/creator/dashboard/actions";

// Mock dependencies for startPublisherAgreementAction
const mockCreateEsignEnvelopeUseCase = vi.fn();
vi.mock("../../../../src/adapters/settings/env_settings.adapter", () => ({
  EnvSettingsAdapter: vi.fn(),
}));
vi.mock("../../../../src/use_cases/create_esign_envelope", () => ({
  createEsignEnvelopeUseCase: (...args: unknown[]) => mockCreateEsignEnvelopeUseCase(...args),
}));

let currentPortalSession: { user: { id: string; email: string }; supabase: SupabaseClient } | null = null;
vi.mock("../review-state", async (original) => ({ ...(await original<object>()), loadReviewState: async () => ({ state: { shown: ["i1"], withheld: false, open: 0, later: 0 }, error: null }) }));
vi.mock("../supabase-server", () => ({
  getPortalSession: vi.fn(async () => currentPortalSession),
  // startPublisherAgreementAction reads the session through the verified helper (revoked sessions refused).
  getVerifiedPortalSession: vi.fn(async () => currentPortalSession),
  clearPortalCookies: vi.fn(),
}));

vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    const err = new Error(`NEXT_REDIRECT:${url}`) as Error & { digest: string };
    err.digest = `NEXT_REDIRECT;${url}`;
    throw err;
  },
  // Mirrors next/navigation: re-throw only Next navigation signals (redirect/notFound).
  unstable_rethrow: (err: unknown) => {
    if (err && typeof err === "object" && "digest" in err) throw err;
  },
}));

describe("resolveCreatorProduct", () => {
  it("orders by created_at ascending then id ascending and reads one book more than the cap", async () => {
    const limitMock = vi.fn().mockResolvedValue({
      data: [{ id: "p1", title: "Book One", created_at: "2026-01-01" }],
      error: null,
    });
    const orderIdMock = vi.fn().mockReturnValue({ limit: limitMock });
    const orderCreatedAtMock = vi.fn().mockReturnValue({ order: orderIdMock });
    const selectMock = vi.fn().mockReturnValue({ order: orderCreatedAtMock });
    const fromMock = vi.fn().mockReturnValue({ select: selectMock });

    const supabase = { from: fromMock } as unknown as SupabaseClient;

    const result = await resolveCreatorProduct(supabase, "id, title, release_path");

    expect(fromMock).toHaveBeenCalledWith("products");
    expect(selectMock).toHaveBeenCalledWith("id, title, slug, release_path"); // the picker's columns, each once
    expect(orderCreatedAtMock).toHaveBeenCalledWith("created_at", { ascending: true });
    expect(orderIdMock).toHaveBeenCalledWith("id", { ascending: true });
    expect(limitMock).toHaveBeenCalledWith(GLOBAL.portal.max_products_per_creator + 1);
    expect(result).toEqual({
      product: { id: "p1", title: "Book One", created_at: "2026-01-01" },
      error: null,
      choices: null,
      scope: "",
    });
  });

  it("returns null product and propagates error when supabase fails", async () => {
    const dbError = { message: "connection error" };
    const limitMock = vi.fn().mockResolvedValue({
      data: null,
      error: dbError,
    });
    const orderIdMock = vi.fn().mockReturnValue({ limit: limitMock });
    const orderCreatedAtMock = vi.fn().mockReturnValue({ order: orderIdMock });
    const selectMock = vi.fn().mockReturnValue({ order: orderCreatedAtMock });
    const fromMock = vi.fn().mockReturnValue({ select: selectMock });

    const supabase = { from: fromMock } as unknown as SupabaseClient;

    const result = await resolveCreatorProduct(supabase, "id");
    expect(result).toEqual({
      product: null,
      error: dbError,
      choices: null,
      scope: "",
    });
  });

  it("treats an answer with neither rows nor an error as a fault, not as a missing product", async () => {
    const chain = { select: vi.fn(), order: vi.fn(), limit: vi.fn().mockResolvedValue({ data: null, error: null }) };
    chain.select.mockReturnValue(chain);
    chain.order.mockReturnValue(chain);
    const supabase = { from: vi.fn().mockReturnValue(chain) } as unknown as SupabaseClient;

    const result = await resolveCreatorProduct(supabase, "id");
    expect(result.product).toBeNull();
    expect(result.error).toBeInstanceOf(Error);
    expect(result.error?.message).toBe("products read returned neither rows nor an error");
  });

  it("returns null product when data array is empty", async () => {
    const limitMock = vi.fn().mockResolvedValue({
      data: [],
      error: null,
    });
    const orderIdMock = vi.fn().mockReturnValue({ limit: limitMock });
    const orderCreatedAtMock = vi.fn().mockReturnValue({ order: orderIdMock });
    const selectMock = vi.fn().mockReturnValue({ order: orderCreatedAtMock });
    const fromMock = vi.fn().mockReturnValue({ select: selectMock });

    const supabase = { from: fromMock } as unknown as SupabaseClient;

    const result = await resolveCreatorProduct(supabase, "id");
    expect(result).toEqual({
      product: null,
      error: null,
      choices: null,
      scope: "",
    });
  });
});

describe("which book (audit D04)", () => {
  const A = { id: "a", title: "First", slug: "first" };
  const B = { id: "b", title: "Second", slug: "second" };
  const read = (books: unknown[], wanted?: unknown) => {
    const chain = { select: vi.fn(), order: vi.fn(), limit: vi.fn().mockResolvedValue({ data: books, error: null }) };
    chain.select.mockReturnValue(chain);
    chain.order.mockReturnValue(chain);
    return resolveCreatorProduct({ from: () => chain } as unknown as SupabaseClient, "id, title", wanted);
  };

  it.each<[string, unknown[], unknown, unknown, string]>([
    ["one book, none named", [A], undefined, A, ""],
    ["one book, a blank name", [A], "", A, ""],
    ["one book, named", [A], "a", A, ""],
    ["several, the second named", [A, B], "b", B, "?product=b"],
  ])("%s: that book", async (_case, books, wanted, product, scope) => {
    expect(await read(books, wanted)).toEqual({ product, error: null, choices: null, scope });
  });

  it.each<[string, unknown[], unknown]>([
    ["several, none named", [A, B], null],
    ["several, an unknown one", [A, B], "c"],
    ["several, two named at once", [A, B], ["a", "b"]],
    ["one book, but another one named", [A], "c"],
  ])("%s: no book, a choice", async (_case, books, wanted) => {
    expect(await read(books, wanted)).toEqual({ product: null, error: null, choices: books, scope: "" });
  });

  // Every number of books with every way to name one: a book is returned only when it is the named one, or the only one and none is named.
  const all = [[], [A], [A, B]].flatMap((books) => [undefined, "a", "b", "c", ["a", "b"]].map((wanted) => ({ books, wanted })));
  it.each(all)("$books.length books, asked for $wanted", async ({ books, wanted }) => {
    const { product, choices, error } = await read(books, wanted);
    const expected = books.find((book) => (wanted === undefined ? books.length === 1 : book.id === wanted)) ?? null;
    expect(product).toEqual(expected);
    expect(choices).toEqual(expected === null && books.length > 0 ? books : null);
    expect(error).toBeNull();
  });

  it("more books than the cap is a fault, never a shortened list", async () => {
    const many = Array.from({ length: GLOBAL.portal.max_products_per_creator + 1 }, (_, i) => ({ id: String(i) }));
    expect((await read(many, "0")).error?.message).toContain("more than");
  });
});

describe("C3 binding (startPublisherAgreementAction)", () => {
  beforeEach(() => {
    vi.stubEnv("NEXT_PUBLIC_SITE_ORIGIN", "https://site.example.test");
    mockCreateEsignEnvelopeUseCase.mockReset();
    mockCreateEsignEnvelopeUseCase.mockResolvedValue({ signUrl: "https://firma.example/sign/abc" });
  });

  const setupSupabaseConsents = (consentsData: unknown[] | null, error: unknown = null, primaryProductId: string | null = "prod-new") => {
    const rangeMock = vi.fn().mockImplementation(async (from: number, to: number) => ({
      data: error ? null : (consentsData ? consentsData.slice(from, to + 1) : []),
      error,
    }));
    const limitMock = vi.fn().mockResolvedValue({ data: consentsData, error });
    const orderMock: ReturnType<typeof vi.fn> = vi.fn();
    orderMock.mockReturnValue({
      order: orderMock,
      range: rangeMock,
      limit: limitMock,
    });
    const inMock = vi.fn().mockReturnValue({ order: orderMock });
    const eqMock = vi.fn().mockReturnValue({ in: inMock, order: orderMock, limit: limitMock, range: rangeMock });
    inMock.mockReturnValue({ order: orderMock, eq: eqMock });
    const selectMock = vi.fn().mockReturnValue({ in: inMock, eq: eqMock });
    const productsChain = {
      order: vi.fn().mockReturnThis(),
      // The primary product carries its owner and release hash (C2 must approve it).
      limit: vi.fn().mockResolvedValue({
        data: primaryProductId ? [{ id: primaryProductId, creator_id: "creator-1", release_sha256: "a".repeat(64) }] : [],
        error: null,
      }),
    };
    const fromMock = vi.fn().mockImplementation((table: string) => {
      if (table === "consents") return { select: selectMock };
      if (table === "products") return { select: vi.fn().mockReturnValue(productsChain) };
      throw new Error(`Unexpected table ${table}`);
    });
    const supabase = {
      auth: {
        getUser: vi.fn().mockResolvedValue({
          data: { user: { id: "user-123", email: "author@example.com" } },
          error: null,
        }),
      },
      from: fromMock,
    } as unknown as SupabaseClient;
    currentPortalSession = {
      user: { id: "user-123", email: "author@example.com" },
      supabase,
    };
    return { fromMock, selectMock, inMock, eqMock };
  };


  it("redirects with load_failed when the consents query errors (a read failure is not a missing approval)", async () => {
    setupSupabaseConsents(null, { message: "query failed" });
    await expect(startPublisherAgreementAction()).rejects.toThrow("NEXT_REDIRECT:/creator/dashboard?error=load_failed");
  });

  it("redirects with c2_required when the consents query returns empty", async () => {
    setupSupabaseConsents([]);
    await expect(startPublisherAgreementAction()).rejects.toThrow("NEXT_REDIRECT:/creator/dashboard?error=c2_required");
  });

  it("redirects with c2_required when there are multiple chain heads (forked)", async () => {
    setupSupabaseConsents([
      { id: "c1", product_id: "prod-1", kind: "C2_release_approval", decision: "given", signed_at: "2026-01-01", supersedes: null },
      { id: "c2", product_id: "prod-2", kind: "C2_release_approval", decision: "given", signed_at: "2026-01-02", supersedes: null },
    ]);
    await expect(startPublisherAgreementAction()).rejects.toThrow("NEXT_REDIRECT:/creator/dashboard?error=c2_required");
  });

  it("redirects with c2_required when the supersedes-chain head is refused", async () => {
    setupSupabaseConsents([
      { id: "c1", product_id: "prod-1", kind: "C2_release_approval", decision: "given", signed_at: "2026-01-01", supersedes: null },
      { id: "c2", product_id: "prod-1", kind: "C2_release_approval", decision: "refused", signed_at: "2026-01-02", supersedes: "c1" },
    ]);
    await expect(startPublisherAgreementAction()).rejects.toThrow("NEXT_REDIRECT:/creator/dashboard?error=c2_required");
  });

  it("redirects with c2_required when all rows are superseded (circular/no head)", async () => {
    setupSupabaseConsents([
      { id: "c1", product_id: "prod-1", kind: "C2_release_approval", decision: "given", signed_at: "2026-01-01", supersedes: "c2" },
      { id: "c2", product_id: "prod-1", kind: "C2_release_approval", decision: "given", signed_at: "2026-01-02", supersedes: "c1" },
    ]);
    await expect(startPublisherAgreementAction()).rejects.toThrow("NEXT_REDIRECT:/creator/dashboard?error=c2_required");
  });

  it("fails closed (c2_required) when the C2 head product is not the primary product every status page reads", async () => {
    setupSupabaseConsents(
      [{ id: "c1", product_id: "prod-other", kind: "C2_release_approval", decision: "given", signed_at: "2026-01-01", supersedes: null }],
      null,
      "prod-primary",
    );
    await expect(startPublisherAgreementAction()).rejects.toThrow("NEXT_REDIRECT:/creator/dashboard?error=c2_required");
    expect(mockCreateEsignEnvelopeUseCase).not.toHaveBeenCalled();
  });

  it("picks the C2 head product and creates envelope when head decision is given", async () => {
    const { selectMock } = setupSupabaseConsents([
      { id: "c1_data", product_id: "prod-new", kind: "C1_data_accuracy", decision: "given", signed_at: "2026-01-01", supersedes: null },
      { id: "c1", product_id: "prod-old", kind: "C2_release_approval", decision: "given", signed_at: "2026-01-01", supersedes: null, document_sha256: "a".repeat(64) },
      { id: "c2", product_id: "prod-new", kind: "C2_release_approval", decision: "given", signed_at: "2026-01-02", supersedes: "c1", document_sha256: "a".repeat(64) },
    ]);

    await expect(startPublisherAgreementAction()).rejects.toThrow("NEXT_REDIRECT:https://firma.example/sign/abc");

    // Creator-wide loader (loadCreatorConsentRows): the complete chain, with the set-supersession column.
    expect(selectMock).toHaveBeenCalledWith("id, kind, decision, product_id, supersedes, supersedes_ids, document_sha256, signed_at");
    expect(mockCreateEsignEnvelopeUseCase).toHaveBeenCalledWith(
      expect.objectContaining({
        productId: "prod-new",
        userId: "user-123",
        userEmail: "author@example.com",
      }),
      expect.anything(),
      expect.objectContaining({ saveEnvelope: expect.any(Function), findEnvelope: expect.any(Function) }),
    );
  });

});
