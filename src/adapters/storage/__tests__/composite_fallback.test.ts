import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GLOBAL } from "../../../../payments/src/settings_registry";
import { CompositeStorageAdapter } from "../r2.adapter";

// PR 185: the buyer's deadline covers both storages, so a hung primary must leave the fallback time to answer.
const signer = (answer: () => Promise<string | null>) => ({ createSignedDownloadUrl: vi.fn(answer) });

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("CompositeStorageAdapter", () => {
  it("serves the fallback inside the buyer deadline when the primary hangs", async () => {
    const fallback = signer(async () => "https://fallback.test/x");
    const url = new CompositeStorageAdapter(signer(() => new Promise(() => undefined)), fallback).createSignedDownloadUrl("x.pdf", 300);
    await vi.advanceTimersByTimeAsync(GLOBAL.payments.buyer_db_read_timeout_ms - 1);
    expect(fallback.createSignedDownloadUrl).toHaveBeenCalledWith("x.pdf", 300);
    await expect(url).resolves.toBe("https://fallback.test/x");
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining("did not answer within"));
  });

  it("names a null answer as such, not as a timeout", async () => {
    await new CompositeStorageAdapter(signer(async () => null), signer(async () => "https://fallback.test/x")).createSignedDownloadUrl("x.pdf", 300);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining("returned null"));
  });

  it("uses the primary's URL, leaves the fallback alone and keeps no timer", async () => {
    const fallback = signer(async () => "https://fallback.test/x");
    await expect(new CompositeStorageAdapter(signer(async () => "https://r2.test/x"), fallback).createSignedDownloadUrl("x.pdf", 300)).resolves.toBe("https://r2.test/x");
    expect(fallback.createSignedDownloadUrl).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});
