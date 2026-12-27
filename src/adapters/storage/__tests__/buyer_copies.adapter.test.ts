import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getBuyerCopiesAdapter } from "../buyer_copies.adapter.ts";

const ENV = { R2_ACCOUNT_ID: "acc", R2_COPIES_ACCESS_KEY_ID: "id", R2_COPIES_SECRET_ACCESS_KEY: "unit-fixture", R2_COPIES_BUCKET_NAME: "copies" };
const KEY = "sales/abc/Book_2027.pdf";
const fetchMock = vi.fn<typeof fetch>();
const store = (timeoutMs = () => 1000) => getBuyerCopiesAdapter(timeoutMs, ENV);
const sent = () => {
  const [url, init] = fetchMock.mock.calls[0];
  return { url: new URL(String(url)), init: init as RequestInit & { headers?: Record<string, string> } };
};

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => void vi.unstubAllGlobals());

describe("the store for buyers' copies", () => {
  it("writes a copy only where nothing is, in its own bucket", async () => {
    fetchMock.mockResolvedValue(new Response(null, { status: 200 }));
    await expect(store().put(KEY, new Uint8Array([1, 2]))).resolves.toBe("written");
    const { url, init } = sent();
    expect(url.host).toBe("acc.r2.cloudflarestorage.com");
    expect(url.pathname).toBe(`/copies/${KEY}`);
    expect(init.method).toBe("PUT");
    expect(init.headers).toMatchObject({ "if-none-match": "*", "Content-Type": "application/pdf" });
    fetchMock.mockResolvedValue(new Response(null, { status: 412 }));
    await expect(store().put(KEY, new Uint8Array([1]))).resolves.toBe("already_there");
  });

  it("reads a copy, and says null only when the store says it is not there", async () => {
    fetchMock.mockResolvedValueOnce(new Response(new Uint8Array([7, 8])));
    await expect(store().read(KEY)).resolves.toEqual(new Uint8Array([7, 8]));
    fetchMock.mockResolvedValueOnce(new Response("no", { status: 404 }));
    await expect(store().read(KEY)).resolves.toBeNull();
    fetchMock.mockResolvedValueOnce(new Response("no", { status: 403, statusText: "Forbidden" }));
    await expect(store().read(KEY)).rejects.toThrow("GET answered 403 Forbidden");
  });

  it("deletes, also what is not there any more", async () => {
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 204 }));
    await expect(store().remove(KEY)).resolves.toBeUndefined();
    expect(sent().init.method).toBe("DELETE");
    fetchMock.mockResolvedValueOnce(new Response("busy", { status: 503, statusText: "Service Unavailable" }));
    await expect(store().remove(KEY)).rejects.toThrow("DELETE answered 503 Service Unavailable");
  });

  it.each([
    ["put", () => store().put(KEY, new Uint8Array([1]))],
    ["read", () => store().read(KEY)],
    ["remove", () => store().remove(KEY)],
  ])("%s: a broken connection is an error that does not show the signed address", async (_name, call) => {
    fetchMock.mockImplementation(async (url) => { throw new TypeError(`fetch failed for ${String(url)}`); });
    const message = await call().then(() => "", (err: Error) => err.message);
    expect(message).toContain("failed");
    expect(message).not.toContain("X-Amz-Signature");
  });

  it.each([
    ["put", (s: ReturnType<typeof store>) => s.put(KEY, new Uint8Array([1]))],
    ["read", (s: ReturnType<typeof store>) => s.read(KEY)],
    ["remove", (s: ReturnType<typeof store>) => s.remove(KEY)],
  ])("%s: each request gets the time that is left when it starts", async (_name, call) => {
    fetchMock.mockImplementation(async () => new Response("x", { status: 200 }));
    const limit = vi.spyOn(AbortSignal, "timeout");
    const left = [900, 200];
    const copies = store(() => left.shift() as number);
    await call(copies);
    await call(copies);
    expect(limit.mock.calls).toEqual([[900], [200]]);
    limit.mockRestore();
  });

  it("gives a buyer an address that ends after the given time", () => {
    const url = new URL(store().downloadUrl(KEY, 60));
    expect(url.pathname).toBe(`/copies/${KEY}`);
    expect(url.searchParams.get("X-Amz-Expires")).toBe("60");
  });

  it.each(Object.keys(ENV))("without %s it names what is missing, and does not take the key of the books", (name) => {
    const env = { ...ENV, R2_ACCESS_KEY_ID: "books", R2_SECRET_ACCESS_KEY: "books", R2_BUCKET_NAME: "books", [name]: " " };
    expect(() => getBuyerCopiesAdapter(() => 1000, env)).toThrow(`${name} missing`);
  });
});
