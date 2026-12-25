// The creator's link and check use the stored release file, never another bucket, and never throw.
import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({ admin: vi.fn(), from: vi.fn(), sign: vi.fn(), download: vi.fn() }));
vi.mock("../../../../payments/src/supabase_admin", () => ({ getSupabaseAdmin: m.admin }));

import { GLOBAL } from "../../../../payments/src/settings_registry";
import { releaseFileLink, releaseFileSha256 } from "../release-file";

const PATH = "release/p1_book.pdf";
const BYTES = "%PDF-1.7 book";

beforeEach(() => {
  vi.resetAllMocks();
  m.from.mockReturnValue({ createSignedUrl: m.sign, download: (path: string) => ({ asStream: () => m.download(path) }) });
  m.admin.mockResolvedValue({ storage: { from: m.from } });
  m.sign.mockResolvedValue({ data: { signedUrl: "https://files.example.test/x" }, error: null });
  m.download.mockResolvedValue({ data: new Blob([BYTES]).stream(), error: null });
});

describe("release file", () => {
  it("links to the file that buyers' copies are made from", async () => {
    expect(await releaseFileLink(PATH)).toEqual({ url: "https://files.example.test/x", error: null });
    expect(m.from).toHaveBeenCalledExactlyOnceWith(GLOBAL.delivery.bucket);
    expect(m.sign).toHaveBeenCalledExactlyOnceWith(PATH, 3600);
  });

  it("hashes the stored bytes of the same file", async () => {
    expect(await releaseFileSha256(PATH)).toEqual({ sha256: createHash("sha256").update(BYTES).digest("hex"), error: null });
    expect(m.from).toHaveBeenCalledExactlyOnceWith(GLOBAL.delivery.bucket);
    expect(m.download).toHaveBeenCalledExactlyOnceWith(PATH);
  });

  it("a file that breaks off halfway has no hash", async () => {
    const broken = new ReadableStream({ start: (c) => c.enqueue(new Uint8Array([1])), pull: (c) => c.error(new Error("connection reset")) });
    m.download.mockResolvedValue({ data: broken, error: null });
    expect(await releaseFileSha256(PATH)).toEqual({ sha256: null, error: expect.objectContaining({ message: "connection reset" }) });
  });

  it.each([
    ["storage refuses", () => { m.sign.mockResolvedValue({ data: null, error: { message: "Object not found" } }); m.download.mockResolvedValue({ data: null, error: { message: "Object not found" } }); }, "Object not found"],
    ["storage says nothing", () => { m.sign.mockResolvedValue({ data: null, error: null }); m.download.mockResolvedValue({ data: null, error: null }); }, "storage returned neither"],
    ["storage breaks", () => { m.sign.mockRejectedValue(new Error("fetch failed")); m.download.mockRejectedValue(new Error("fetch failed")); }, "fetch failed"],
    ["the server key is missing", () => { m.admin.mockResolvedValue(null); }, "not configured"],
  ])("returns the error when %s", async (_case, arrange, message) => {
    arrange();
    expect(await releaseFileLink(PATH)).toEqual({ url: null, error: expect.objectContaining({ message: expect.stringContaining(message) }) });
    expect(await releaseFileSha256(PATH)).toEqual({ sha256: null, error: expect.objectContaining({ message: expect.stringContaining(message) }) });
  });
});
