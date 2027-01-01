import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ESIGN_CONFIG } from "../../../config/esign.ts";
import { getAgreementCopiesAdapter } from "../agreement_copies.adapter.ts";

const ENV = { R2_ACCOUNT_ID: "acc", R2_AGREEMENTS_ACCESS_KEY_ID: "id", R2_AGREEMENTS_SECRET_ACCESS_KEY: "unit-fixture", R2_AGREEMENTS_BUCKET_NAME: "agreements" };
const fetchMock = vi.fn<typeof fetch>();

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => void vi.unstubAllGlobals());

describe("the second store for signed agreements", () => {
  it("writes to its own bucket, and only where nothing is", async () => {
    fetchMock.mockResolvedValue(new Response(null, { status: 200 }));
    await expect(getAgreementCopiesAdapter(ENV).put("user/env.pdf", new Uint8Array([1]))).resolves.toBe("written");
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(new URL(String(url)).pathname).toBe("/agreements/user/env.pdf");
    expect((init as RequestInit).headers).toMatchObject({ "if-none-match": "*" });
  });

  it("gives each request the time limit of the settings", async () => {
    const limit = vi.spyOn(AbortSignal, "timeout");
    fetchMock.mockImplementation(async () => new Response(new Uint8Array([1])));
    const store = getAgreementCopiesAdapter(ENV);
    await store.read("user/env.pdf");
    await store.put("user/env.pdf", new Uint8Array([1]));
    expect(limit.mock.calls).toEqual([[ESIGN_CONFIG.storage_fetch_timeout_ms], [ESIGN_CONFIG.storage_fetch_timeout_ms]]);
    expect(fetchMock.mock.calls.map(([, init]) => init?.signal)).toEqual(limit.mock.results.map((made) => made.value));
    limit.mockRestore();
  });

  it("names itself in a fault, never the signed address", async () => {
    fetchMock.mockResolvedValue(new Response("no", { status: 403, statusText: "Forbidden" }));
    await expect(getAgreementCopiesAdapter(ENV).read("user/env.pdf")).rejects.toThrow(/^agreement copies: GET answered 403 Forbidden$/);
  });

  it("reads no file that is larger than the first bucket takes", async () => {
    fetchMock.mockResolvedValue(new Response(new Uint8Array(ESIGN_CONFIG.signed_pdf_max_bytes + 1)));
    await expect(getAgreementCopiesAdapter(ENV).read("user/env.pdf")).rejects.toThrow();
  });

  it.each(Object.keys(ENV))("is not set up without %s, and never takes the buyers' bucket instead", (name) => {
    const env = { ...ENV, R2_COPIES_ACCESS_KEY_ID: "x", R2_COPIES_SECRET_ACCESS_KEY: "unit-fixture", R2_COPIES_BUCKET_NAME: "copies", [name]: " " };
    expect(() => getAgreementCopiesAdapter(env)).toThrow(`${name} missing`);
  });
});
