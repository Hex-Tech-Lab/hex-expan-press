// Supabase Storage egress is billed, so every time the composite adapter falls back to it, the caller must be told.
import { describe, it, expect, vi, afterEach } from "vitest";
import { CompositeStorageAdapter } from "../r2.adapter.ts";

describe("CompositeStorageAdapter fallback reporting", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("reports the object path once when the primary returns no URL, then serves from the fallback", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const primary = { createSignedDownloadUrl: vi.fn().mockResolvedValue(null) };
    const fallback = { createSignedDownloadUrl: vi.fn().mockResolvedValue("https://supabase.example/signed/book.pdf") };
    const onFallback = vi.fn();

    const adapter = new CompositeStorageAdapter(primary as never, fallback as never, onFallback);
    const url = await adapter.createSignedDownloadUrl("releases/book.pdf", 300);

    expect(url).toBe("https://supabase.example/signed/book.pdf");
    expect(onFallback).toHaveBeenCalledTimes(1);
    expect(onFallback).toHaveBeenCalledWith("releases/book.pdf");
  });

  it("does not report when the primary serves the object", async () => {
    const primary = { createSignedDownloadUrl: vi.fn().mockResolvedValue("https://r2.example/signed/book.pdf") };
    const fallback = { createSignedDownloadUrl: vi.fn() };
    const onFallback = vi.fn();

    const adapter = new CompositeStorageAdapter(primary as never, fallback as never, onFallback);
    const url = await adapter.createSignedDownloadUrl("releases/book.pdf", 300);

    expect(url).toBe("https://r2.example/signed/book.pdf");
    expect(onFallback).not.toHaveBeenCalled();
    expect(fallback.createSignedDownloadUrl).not.toHaveBeenCalled();
  });
});
