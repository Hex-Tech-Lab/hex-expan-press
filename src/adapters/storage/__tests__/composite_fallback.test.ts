import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GLOBAL } from "../../../../payments/src/settings_registry";
import { reportPaymentFault } from "../../../infrastructure/fault_reporter";
import { CompositeStorageAdapter, R2StorageAdapter, getDeliveryStorageAdapter } from "../r2.adapter";

vi.mock("../../../infrastructure/fault_reporter", () => ({ reportPaymentFault: vi.fn() }));
const reported = (path: string, message: string) =>
  expect(vi.mocked(reportPaymentFault).mock.calls).toEqual([
    [expect.objectContaining({ message: expect.stringContaining(message) }), expect.objectContaining({ area: "delivery-storage", level: "warning", tags: { path } })],
  ]);

// PR 185: the buyer's deadline covers both storages, so a hung primary must leave the fallback time to answer.
const signer = (answer: () => Promise<string | null>) => ({ createSignedDownloadUrl: vi.fn(answer) });

beforeEach(() => {
  vi.useFakeTimers();
  vi.mocked(reportPaymentFault).mockClear();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe("CompositeStorageAdapter", () => {
  it("serves the fallback inside the buyer deadline when the primary hangs", async () => {
    const fallback = signer(async () => "https://fallback.test/x");
    const url = new CompositeStorageAdapter(signer(() => new Promise(() => undefined)), fallback).createSignedDownloadUrl("x.pdf", 300);
    await vi.advanceTimersByTimeAsync(GLOBAL.payments.buyer_db_read_timeout_ms - 1);
    expect(fallback.createSignedDownloadUrl).toHaveBeenCalledWith("x.pdf", 300);
    await expect(url).resolves.toBe("https://fallback.test/x");
    reported("r2_timeout", "did not answer within");
  });

  it("leaves the report of a null answer to the primary, which knows the reason", async () => {
    await new CompositeStorageAdapter(signer(async () => null), signer(async () => "https://fallback.test/x")).createSignedDownloadUrl("x.pdf", 300);
    expect(reportPaymentFault).not.toHaveBeenCalled();
  });

  it("uses the primary's URL, leaves the fallback alone and keeps no timer", async () => {
    const fallback = signer(async () => "https://fallback.test/x");
    await expect(new CompositeStorageAdapter(signer(async () => "https://r2.test/x"), fallback).createSignedDownloadUrl("x.pdf", 300)).resolves.toBe("https://r2.test/x");
    expect(fallback.createSignedDownloadUrl).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    expect(reportPaymentFault).not.toHaveBeenCalled();
  });

  it.each([
    ["production", "", 1],
    ["production", "set", 0],
    [undefined, "", 0],
  ])("VERCEL_ENV=%s with R2 values '%s': reports a missing configuration %i time(s)", (vercelEnv, value, times) => {
    vi.stubEnv("NODE_ENV", "test");
    vi.stubEnv("AWS_LAMBDA_FUNCTION_NAME", "");
    vi.stubEnv("VERCEL_ENV", vercelEnv);
    for (const name of ["ACCOUNT_ID", "ACCESS_KEY_ID", "SECRET_ACCESS_KEY", "BUCKET_NAME"]) vi.stubEnv(`R2_${name}`, value);
    for (const name of ["ACCOUNT_ID", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY", "R2_BUCKET"]) vi.stubEnv(`CLOUDFLARE_${name}`, "");
    getDeliveryStorageAdapter({} as never);
    if (times === 1) reported("r2_not_configured", "R2 is not configured");
    else expect(reportPaymentFault).not.toHaveBeenCalled();
  });
});

describe("R2StorageAdapter: every answer of null says why", () => {
  const MARKER = "x-amz-meta-supabase-etag";
  it.each<[string, number, Record<string, string>, string | null, string]>([
    ["r2_copy_missing", 404, {}, "e1", "no copy"],
    ["source_etag_unknown", 200, { [MARKER]: "e1" }, null, "source ETag unknown"],
    ["r2_copy_unmarked", 200, {}, "e1", "no source ETag marker"],
    ["r2_copy_stale", 200, { [MARKER]: "e0" }, "e1", "stale"],
    ["r2_unavailable", 500, {}, "e1", "status 500"],
  ])("%s", async (path, status, headers, source, message) => {
    const adapter = new R2StorageAdapter({
      accountId: "acc", accessKeyId: "ak", secretAccessKey: "sk", bucket: "b",
      fetchImpl: (async () => new Response(null, { status, headers })) as typeof fetch,
      resolveSourceEtag: async () => source,
    });
    await expect(adapter.createSignedDownloadUrl("x.pdf", 300)).resolves.toBeNull();
    reported(path, message);
    // The adapter also runs without a fallback (launch_product), so it says only what it knows.
    expect((vi.mocked(reportPaymentFault).mock.calls[0][0] as Error).message).toMatch(/; no R2 link given$/);
  });
});

it("reports why the source file could not be compared", async () => {
  const boom = new Error("source listing failed: boom");
  const adapter = new R2StorageAdapter({
    accountId: "acc", accessKeyId: "ak", secretAccessKey: "sk", bucket: "b",
    fetchImpl: async () => new Response(null, { status: 200, headers: { "x-amz-meta-supabase-etag": "e1" } }),
    resolveSourceEtag: async () => { throw boom; },
  });
  await expect(adapter.createSignedDownloadUrl("x.pdf", 300)).resolves.toBeNull();
  reported("r2_unavailable", "source listing failed: boom");
});

it("sends the original error with an R2 failure", async () => {
  const boom = new Error("socket hang up");
  const adapter = new R2StorageAdapter({
    accountId: "acc", accessKeyId: "ak", secretAccessKey: "sk", bucket: "b",
    fetchImpl: async () => { throw boom; },
    resolveSourceEtag: async () => "e1",
  });
  await expect(adapter.createSignedDownloadUrl("x.pdf", 300)).resolves.toBeNull();
  reported("r2_unavailable", "Checking or signing the R2 copy failed: socket hang up");
  expect(vi.mocked(reportPaymentFault).mock.calls[0][0]).toMatchObject({ cause: boom });
});

// PR review, 24 Dec: a primary slower than the limit reported r2_timeout and then its own reason for the same download.
it.each<[string, () => Promise<Response>, () => Promise<string | null>]>([
  ["R2 answers late that it has no copy", () => after(new Response(null, { status: 404 })), async () => "e1"],
  ["R2 fails late", () => after(new Response(null, { status: 500 })), async () => "e1"],
  ["the source is read late", async () => new Response(null, { status: 200, headers: { "x-amz-meta-supabase-etag": "e0" } }), () => after("e1")],
])("one download, one report: %s", async (_name, fetchImpl, resolveSourceEtag) => {
  const primary = new R2StorageAdapter({ accountId: "acc", accessKeyId: "ak", secretAccessKey: "sk", bucket: "b", fetchImpl: fetchImpl as typeof fetch, resolveSourceEtag });
  const url = new CompositeStorageAdapter(primary, signer(async () => "https://fallback.test/x")).createSignedDownloadUrl("x.pdf", 300);
  await vi.advanceTimersByTimeAsync(GLOBAL.payments.buyer_db_read_timeout_ms * 2);
  await expect(url).resolves.toBe("https://fallback.test/x");
  reported("r2_timeout", "did not answer within");
});

function after<T>(value: T): Promise<T> {
  return new Promise((resolve) => setTimeout(() => resolve(value), GLOBAL.payments.buyer_db_read_timeout_ms));
}
