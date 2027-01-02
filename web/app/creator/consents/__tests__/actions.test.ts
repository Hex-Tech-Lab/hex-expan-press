// Sibling regression tests for the Wave 6.1 consent-signing Server Action
// (qa-intel rule: auth-bearing changes need sibling tests).
// Contract: ssr session is the only credential (fail-closed redirect);
// only C1/C2 are user-signable; the legal-name rule is enforced server-side;
// the server writes it through submit_consent for the session's person.
import { describe, it, expect, vi, beforeEach } from "vitest";

const sentryCaptureMock = vi.hoisted(() => vi.fn());
vi.mock("@sentry/nextjs", () => ({ captureException: sentryCaptureMock }));

const releaseFileSha256 = vi.hoisted(() => vi.fn());
vi.mock("../../../../src/lib/release-file", () => ({ releaseFileSha256 }));

const rpcMock = vi.fn();
const PATH = "release/p1_book.pdf";
let releasePath: string | null = PATH;
let releaseSha: string | null = "a".repeat(64);
let productQueryResult: { data: Array<{ id: string; release_sha256: string | null }> | null; error?: { message: string } | null } | null = null;
const productSelect = {
  select: vi.fn(() => ({
    order: vi.fn(() => ({
      order() { return this; },
      limit: vi.fn(async () => productQueryResult ?? { data: [{ id: "p1", release_sha256: releaseSha, release_path: releasePath }], error: null }),
    })),
  })),
};

vi.mock("../../../../src/lib/supabase-server", () => ({
  getVerifiedPortalSession: vi.fn(async () => ({
    user: { id: "u1", email: "a@b.c", app_metadata: { provider: "google" } },
    supabase: { from: () => productSelect },
  })),
}));

const admin = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock("../../../../../payments/src/supabase_admin", () => ({ getSupabaseAdmin: admin.get }));

const headerMap = vi.hoisted(() => ({ current: new Map<string, string>() }));
const DEFAULT_HEADERS: Array<[string, string]> = [
  ["x-forwarded-for", "203.0.113.9, 10.0.0.1"],
  ["user-agent", "vitest-agent/1.0"],
];
headerMap.current = new Map(DEFAULT_HEADERS);

vi.mock("next/headers", () => ({
  headers: async () => headerMap.current as unknown as Headers,
}));

vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Error(`NEXT_REDIRECT:${url}`);
  },
}));

vi.mock("next/cache", () => ({
  revalidatePath: vi.fn(),
}));

import { signConsentAction } from "../actions";

function fd(kind: string, name: string, shownSha: string | null = "a".repeat(64)): FormData {
  const f = new FormData();
  f.set("kind", kind);
  f.set("typedName", name);
  f.set("textVersion", "v1.4");
  if (kind === "C2_release_approval" && shownSha !== null) f.set("releaseSha256", shownSha);
  return f;
}

describe("signConsentAction (Wave 6.1)", () => {
  beforeEach(() => {
    headerMap.current = new Map(DEFAULT_HEADERS);
    rpcMock.mockReset();
    admin.get.mockReset().mockResolvedValue({ rpc: rpcMock });
    sentryCaptureMock.mockReset();
    rpcMock.mockResolvedValue({ error: null });
    releaseSha = "a".repeat(64);
    releasePath = PATH;
    releaseFileSha256.mockReset().mockResolvedValue({ sha256: "a".repeat(64), error: null });
    productQueryResult = null;
  });

  it("fails closed to the signin redirect when there is no session", async () => {
    const { getVerifiedPortalSession } = await import("../../../../src/lib/supabase-server");
    (getVerifiedPortalSession as ReturnType<typeof vi.fn>).mockResolvedValueOnce(null);
    await expect(signConsentAction({}, fd("C1_data_accuracy", "Jane Example"))).rejects.toThrow(
      "NEXT_REDIRECT:/creator/signin",
    );
    expect(rpcMock).not.toHaveBeenCalled();
  });

  it("rejects a name that is not a full legal name (single word) without writing", async () => {
    const res = await signConsentAction({}, fd("C1_data_accuracy", "Jane"));
    expect(res.ok).toBeUndefined();
    expect(res.error).toMatch(/full legal name/i);
    expect(rpcMock).not.toHaveBeenCalled();
  });

  it("rejects unknown consent kinds — C3 comes only from the Firma webhook", async () => {
    const res = await signConsentAction({}, fd("C3_revenue_split", "Jane Example"));
    expect(res.error).toMatch(/unknown consent/i);
    expect(rpcMock).not.toHaveBeenCalled();
  });

  it.each([
    ["x-real-ip wins over a spoofed x-forwarded-for", [["x-real-ip", "198.51.100.7"], ["x-forwarded-for", "6.6.6.6"]], "198.51.100.7"],
    ["x-vercel-forwarded-for when x-real-ip is absent", [["x-vercel-forwarded-for", "198.51.100.8, 10.0.0.1"], ["x-forwarded-for", "6.6.6.6"]], "198.51.100.8"],
    ["0.0.0.0 when no IP header is present", [], "0.0.0.0"],
  ] as Array<[string, Array<[string, string]>, string]>)("audit IP: %s", async (_l, hs, want) => {
    headerMap.current = new Map([...hs, ["user-agent", "vitest-agent/1.0"]]);
    await signConsentAction({}, fd("C1_data_accuracy", "Jane Example"));
    expect(rpcMock).toHaveBeenCalledWith("submit_consent", expect.objectContaining({ p_ip: want }));
  });

  it.each([["an older wording", "v1.1"], ["no version, as before this rule", null]])("signs nothing when the page showed %s", async (_case, version) => {
    for (const kind of ["C1_data_accuracy", "C2_release_approval"]) {
      const form = fd(kind, "Jane Example");
      if (version) form.set("textVersion", version);
      else form.delete("textVersion");
      expect((await signConsentAction({}, form)).error).toContain("so nothing was signed. Please reload the page");
    }
    expect(rpcMock).not.toHaveBeenCalled();
    expect(sentryCaptureMock).toHaveBeenCalledTimes(2);
  });

  it("records C1 with the zeros document hash and request IP/UA", async () => {
    const res = await signConsentAction({}, fd("C1_data_accuracy", "Jane Example"));
    expect(res).toEqual({ ok: true });
    expect(rpcMock).toHaveBeenCalledWith(
      "submit_consent",
      expect.objectContaining({
        p_product_id: "p1",
        p_kind: "C1_data_accuracy",
        p_decision: "given",
        p_text_version: "v1.4",
        p_document_sha256: "0".repeat(64),
        p_typed_name: "Jane Example",
        p_ip: "203.0.113.9",
        p_user_agent: "vitest-agent/1.0",
        p_auth_provider: "google",
        p_user_id: "u1",
      }),
    );
  });

  it("records C2 with the product release hash when present", async () => {
    const res = await signConsentAction({}, fd("C2_release_approval", "Jane Example"));
    expect(res).toEqual({ ok: true });
    expect(rpcMock).toHaveBeenCalledWith(
      "submit_consent",
      expect.objectContaining({
        p_kind: "C2_release_approval",
        p_document_sha256: "a".repeat(64),
      }),
    );
  });

  it.each([["another file", "b".repeat(64)], ["no file named", null], ["a blank name", ""]])(
    "refuses C2 when the page showed something else than the current release (%s)",
    async (_case, shown) => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const res = await signConsentAction({}, fd("C2_release_approval", "Jane Example", shown));
      expect(res.error).toMatch(/release file changed/);
      expect(rpcMock).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledOnce();
      warn.mockRestore();
    },
  );

  it.each([["the second book", "p2", "p2"], ["no book", null, null], ["another creator's book", "x", null]])(
    "with several books, a form for %s signs that book or nothing",
    async (_case, productId, signed) => {
      const book = (id: string) => ({ id, release_sha256: releaseSha, release_path: PATH });
      productQueryResult = { data: [book("p1"), book("p2")], error: null };
      const form = fd("C2_release_approval", "Jane Example");
      if (productId) form.set("productId", productId);
      const res = await signConsentAction({}, form);
      if (signed) expect(rpcMock).toHaveBeenCalledExactlyOnceWith("submit_consent", expect.objectContaining({ p_product_id: signed }));
      else {
        expect(res.error).toMatch(/choose the book/);
        expect(rpcMock).not.toHaveBeenCalled();
      }
    },
  );

  it("checks the stored file of the product itself, and only for C2", async () => {
    await signConsentAction({}, fd("C1_data_accuracy", "Jane Example"));
    expect(releaseFileSha256).not.toHaveBeenCalled();
    await signConsentAction({}, fd("C2_release_approval", "Jane Example"));
    expect(releaseFileSha256).toHaveBeenCalledExactlyOnceWith(PATH);
  });

  it.each([
    ["has other bytes", { sha256: "b".repeat(64), error: null }, "does not have the recorded SHA-256", false],
    ["cannot be read", { sha256: null, error: new Error("storage down") }, "storage down", true],
  ])("signs nothing when the stored file %s, and reports it once", async (_case, answer, message, canPass) => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    releaseFileSha256.mockResolvedValue(answer);
    const res = await signConsentAction({}, fd("C2_release_approval", "Jane Example"));
    expect(res.error).toMatch(/nothing was signed/);
    expect(/try again/i.test(res.error ?? "")).toBe(canPass);
    expect(rpcMock).not.toHaveBeenCalled();
    expect(sentryCaptureMock).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ message: expect.stringContaining(message) }), {
      tags: { surface: "consents", query: "release_file_check" },
      extra: { productId: "p1" },
    });
    log.mockRestore();
  });

  it("refuses C2 when the product has a hash but no file", async () => {
    releasePath = null;
    const res = await signConsentAction({}, fd("C2_release_approval", "Jane Example"));
    expect(res.error).toMatch(/isn't ready to approve/);
    expect(rpcMock).not.toHaveBeenCalled();
  });

  it("refuses C2 when the release hash is missing or the zero placeholder — never writes", async () => {
    for (const bad of [null, "0".repeat(64), "not-a-hash"]) {
      releaseSha = bad;
      const res = await signConsentAction({}, fd("C2_release_approval", "Jane Example"));
      expect(res.error).toMatch(/isn't ready to approve/);
    }
    expect(rpcMock).not.toHaveBeenCalled();
  });

  it("signs nothing when the server has no database key, and reports it", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    admin.get.mockResolvedValue(null);
    const res = await signConsentAction({}, fd("C1_data_accuracy", "Jane Example"));
    expect(res.ok).toBeUndefined();
    expect(res.error).toMatch(/could not record/i);
    expect(rpcMock).not.toHaveBeenCalled();
    expect(sentryCaptureMock).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ message: expect.stringContaining("SUPABASE_SECRET_KEY is not set") }), expect.anything());
    log.mockRestore();
  });

  it("maps an RPC failure to a friendly error and reports it once", async () => {
    rpcMock.mockResolvedValueOnce({ error: { message: "append-only violation" } });
    const res = await signConsentAction({}, fd("C1_data_accuracy", "Jane Example"));
    expect(res.error).toMatch(/could not record/i);
    expect(sentryCaptureMock).toHaveBeenCalledTimes(1);
    expect(sentryCaptureMock).toHaveBeenCalledWith(expect.objectContaining({ message: "append-only violation" }), {
      tags: { surface: "consents", query: "submit_consent", kind: "C1_data_accuracy" },
    });
  });

  it("names the open question when the database refused C1 for it", async () => {
    rpcMock.mockResolvedValueOnce({ data: null, error: { code: "23514", message: "C1_data_accuracy: review questions are still open" } });
    const res = await signConsentAction({}, fd("C1_data_accuracy", "Jane Example"));
    expect(res.error).toMatch(/question about your book without an answer.*answer it first/);
  });

  it("does not ask for an answer when no question is shown", async () => {
    rpcMock.mockResolvedValueOnce({ data: null, error: { code: "23514", message: "C1_data_accuracy: the review questions are not ready" } });
    const res = await signConsentAction({}, fd("C1_data_accuracy", "Jane Example"));
    expect(res.error).toMatch(/nothing was signed. Please contact/);
  });

  it("does not say try again when a rule of the database refused the consent, and still reports it", async () => {
    rpcMock.mockResolvedValueOnce({ data: null, error: { code: "23514", message: "consent needs a full legal name" } });
    const res = await signConsentAction({}, fd("C1_data_accuracy", "Jane Example"));
    expect(res.ok).toBeUndefined();
    expect(res.error).toMatch(/nothing was signed/i);
    expect(res.error).toMatch(/contact [^\s@]+@[^\s@]+\.$/);
    expect(res.error).not.toMatch(/try again/i);
    expect(sentryCaptureMock).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ message: "consent needs a full legal name" }), expect.objectContaining({ tags: expect.objectContaining({ query: "submit_consent" }) }));
  });

  it("rejects FormData with missing kind without writing", async () => {
    const f = new FormData();
    f.set("typedName", "Jane Example");
    const res = await signConsentAction({}, f);
    expect(res.error).toMatch(/unknown consent/i);
    expect(rpcMock).not.toHaveBeenCalled();
  });

  it("rejects FormData with missing typedName or non-letter multi-word names without writing", async () => {
    const missingName = new FormData();
    missingName.set("kind", "C1_data_accuracy");
    expect((await signConsentAction({}, missingName)).error).toMatch(/full legal name/i);
    expect((await signConsentAction({}, fd("C1_data_accuracy", "Jane 123"))).error).toMatch(/full legal name/i);
    expect(rpcMock).not.toHaveBeenCalled();
  });

  it("tells a failed product read apart from no linked product, and reports each at its own level", async () => {
    productQueryResult = { data: null, error: { message: "db error" } };
    const errRes = await signConsentAction({}, fd("C1_data_accuracy", "Jane Example"));
    expect(errRes.error).toMatch(/could not record/i);
    expect(sentryCaptureMock).toHaveBeenCalledTimes(1);
    expect(sentryCaptureMock).toHaveBeenCalledWith(expect.objectContaining({ message: "db error" }), { tags: { surface: "consents", query: "products" } });

    productQueryResult = { data: [], error: null };
    const emptyRes = await signConsentAction({}, fd("C1_data_accuracy", "Jane Example"));
    expect(emptyRes.error).toMatch(/no product is linked/i);
    expect(sentryCaptureMock).toHaveBeenCalledTimes(2);
    expect(sentryCaptureMock).toHaveBeenLastCalledWith(expect.any(Error), { level: "warning", tags: { surface: "consents", reason: "no_product" } });

    expect(rpcMock).not.toHaveBeenCalled();
  });

  it("defaults p_user_agent to empty string when user-agent header is absent", async () => {
    headerMap.current = new Map([["x-forwarded-for", "203.0.113.9"]]);
    const res = await signConsentAction({}, fd("C1_data_accuracy", "Jane Example"));
    expect(res).toEqual({ ok: true });
    expect(rpcMock).toHaveBeenCalledWith(
      "submit_consent",
      expect.objectContaining({
        p_user_agent: "",
      }),
    );
  });
});
