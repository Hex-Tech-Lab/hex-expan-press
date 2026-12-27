import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const rpcState = vi.hoisted(() => ({
  calls: [] as Array<{ fn: string; args: Record<string, unknown> }>,
  thrown: null as Error | null,
  hangs: false,
  result: { data: 0 as unknown, error: null as null | { message: string; code?: string } },
}));

vi.mock("@supabase/supabase-js", () => ({
  createClient: () => ({
    rpc: (fn: string, args: Record<string, unknown>) => ({
      abortSignal: async (signal: AbortSignal) => {
        rpcState.calls.push({ fn, args });
        if (rpcState.thrown) throw rpcState.thrown;
        if (rpcState.hangs) await new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
        return rpcState.result;
      },
    }),
  }),
}));

import { GLOBAL } from "../src/settings_registry.ts";
import { RetentionStoreError, purgeExpiredBuyerData, retentionCutoffIso } from "../src/retention.ts";

const NOW = new Date("2029-06-01T00:00:00.000Z");

describe("purgeExpiredBuyerData (retention.ts)", () => {
  beforeEach(() => {
    rpcState.calls.length = 0;
    rpcState.hangs = false;
    rpcState.thrown = null;
    rpcState.result = { data: 3, error: null };
    vi.stubEnv("SUPABASE_URL", "https://unit.test.supabase.co");
    vi.stubEnv("SUPABASE_SECRET_KEY", "unit-test-key");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("calls the single set-based SQL function with the registry window and returns the deleted count", async () => {
    await expect(purgeExpiredBuyerData(NOW)).resolves.toEqual({ contacts_deleted: 3 });
    expect(rpcState.calls).toEqual([
      {
        fn: "purge_expired_sale_contacts",
        args: {
          p_retention_days: GLOBAL.retention.buyer_contact_days,
          p_now: NOW.toISOString(),
        },
      },
    ]);
  });

  it("gives up on a database that never answers, at the time limit of the settings", async () => {
    rpcState.hangs = true;
    const limit = vi.spyOn(AbortSignal, "timeout").mockImplementation(() => {
      const ending = new AbortController();
      setTimeout(() => ending.abort(new DOMException("late", "TimeoutError")), 1);
      return ending.signal;
    });
    try {
      await expect(purgeExpiredBuyerData(NOW)).rejects.toThrow("TimeoutError");
      expect(limit).toHaveBeenCalledWith(GLOBAL.payments.sync_http_timeout_ms);
    } finally {
      limit.mockRestore();
    }
  });

  it("computes exact 24h-day cutoff timestamps", () => {
    const cutoff = retentionCutoffIso(NOW, GLOBAL.retention.buyer_contact_days);
    expect(cutoff).toBe(new Date(NOW.getTime() - GLOBAL.retention.buyer_contact_days * 86_400_000).toISOString());
  });

  it("throws RetentionStoreError when Supabase service credentials are missing", async () => {
    vi.stubEnv("SUPABASE_URL", "");
    vi.stubEnv("SUPABASE_SECRET_KEY", "");
    await expect(purgeExpiredBuyerData(NOW)).rejects.toBeInstanceOf(RetentionStoreError);
    expect(rpcState.calls).toHaveLength(0);
  });

  it("throws RetentionStoreError on RPC error with typed code and without leaking any buyer email", async () => {
    rpcState.result = { data: null, error: { code: "08006", message: "connection failed for secret-buyer@example.com" } };
    let caught: unknown;
    try {
      await purgeExpiredBuyerData(NOW);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(RetentionStoreError);
    expect((caught as RetentionStoreError).code).toBe("08006");
    expect((caught as Error).message).not.toContain("secret-buyer@example.com");
    expect((caught as Error).message).toContain("08006");
  });

  it("leaves RetentionStoreError.code undefined when the RPC error has no code", async () => {
    rpcState.result = { data: null, error: { message: "boom" } };
    let caught: unknown;
    try {
      await purgeExpiredBuyerData(NOW);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(RetentionStoreError);
    expect((caught as RetentionStoreError).code).toBeUndefined();
  });

  it("turns a thrown transport failure into a RetentionStoreError without its raw text", async () => {
    rpcState.thrown = new TypeError("fetch failed for secret-buyer@example.com");
    const caught = await purgeExpiredBuyerData(NOW).catch((e: unknown) => e);
    expect(caught).toBeInstanceOf(RetentionStoreError);
    expect((caught as Error).message).toContain("TypeError");
    expect((caught as Error).message).not.toContain("secret-buyer");
    expect((caught as Error).cause).toBeUndefined();
  });

  it.each([null, -1, 1.5, "3"])("throws RetentionStoreError when the RPC returns a bad count (%s)", async (bad) => {
    rpcState.result = { data: bad, error: null };
    await expect(purgeExpiredBuyerData(NOW)).rejects.toBeInstanceOf(RetentionStoreError);
  });
});
