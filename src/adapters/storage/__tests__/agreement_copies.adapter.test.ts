import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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

  it("names itself in a fault, never the signed address", async () => {
    fetchMock.mockResolvedValue(new Response("no", { status: 403, statusText: "Forbidden" }));
    await expect(getAgreementCopiesAdapter(ENV).read("user/env.pdf")).rejects.toThrow(/^agreement copies: GET answered 403 Forbidden$/);
  });

  it.each(Object.keys(ENV))("is not set up without %s, and never takes the buyers' bucket instead", (name) => {
    const env = { ...ENV, R2_COPIES_ACCESS_KEY_ID: "x", R2_COPIES_SECRET_ACCESS_KEY: "unit-fixture", R2_COPIES_BUCKET_NAME: "copies", [name]: " " };
    expect(() => getAgreementCopiesAdapter(env)).toThrow(`${name} missing`);
  });
});
