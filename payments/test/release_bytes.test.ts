import { afterEach, describe, expect, it, vi } from "vitest";
import { readAtMost } from "../src/release_bytes.ts";

const URL_ = "https://store.test/x.pdf?signature=secret";
afterEach(() => vi.unstubAllGlobals());
const answer = (make: () => Response | Promise<Response>) => vi.stubGlobal("fetch", vi.fn(async () => make()));

describe("readAtMost", () => {
  it("gives the bytes of a file up to the limit, read in several parts", async () => {
    answer(() => new Response(new ReadableStream({ start: (c) => { c.enqueue(new Uint8Array([1, 2])); c.enqueue(new Uint8Array([3])); c.close(); } })));
    expect(await readAtMost(URL_, 3, 1000)).toEqual(new Uint8Array([1, 2, 3]));
    expect(fetch).toHaveBeenCalledExactlyOnceWith(URL_, { redirect: "error", signal: expect.any(AbortSignal) });
  });

  it("stops at the first part over the limit, whatever size the headers state", async () => {
    let parts = 0;
    answer(() => new Response(new ReadableStream({ pull: (c) => { parts++; c.enqueue(new Uint8Array(10)); } }, { highWaterMark: 0 }), { headers: { "content-length": "1" } }));
    await expect(readAtMost(URL_, 25, 1000)).rejects.toThrow("larger than 25 bytes");
    expect(parts).toBe(3);
  });

  it.each<[string, () => Response | Promise<Response>, string]>([
    ["an error page", () => new Response("denied", { status: 403, statusText: "Forbidden" }), "HTTP 403 Forbidden"],
    ["no body", () => new Response(null), "holds no file"],
    ["an answer that names another form of it", () => Promise.reject(new Error("no answer from https://store.test/x%2Fbook.pdf?X-Amz-Signature=abc")), "no answer from [address]"],
    ["no answer", () => Promise.reject(new Error(`no answer from ${URL_}`)), "no answer from [address]"],
  ])("refuses %s and never names the address", async (_case, make, reason) => {
    answer(make);
    const said = await readAtMost(URL_, 9, 1000).then(() => "", (err: Error) => err.message);
    expect(said).toContain(reason);
    expect(said).not.toContain("secret");
  });
});
