import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  assertDatabaseTarget,
  defaultTargetFetch,
  getSupabaseAdmin,
  setDatabaseTargetFetch,
  setDatabaseTargetReporter,
} from "../src/supabase_admin";

// The test project ref and host are the expected test ref in the settings registry (payments.database_target).
const TEST_REF = "wmagphohfsbjolssqctf";
const TEST_URL = `https://${TEST_REF}.supabase.co`;
const PROD_REF = "hywqftbcjhfjegypzpzd";

// The shared harness installs the guard's transport; these tests replace it with their own counter.
function stubHealth(answer: (host: string, key: string) => number): { calls: string[] } {
  const calls: string[] = [];
  setDatabaseTargetFetch(async (input, init) => {
    calls.push(input);
    const key = init?.headers?.apikey ?? "";
    return { status: answer(new URL(input).hostname, key) };
  });
  return { calls };
}

describe("getSupabaseAdmin database target wiring", () => {
  let reported: unknown[];

  beforeEach(() => {
    reported = [];
    setDatabaseTargetReporter((err) => reported.push(err));
    vi.stubEnv("SUPABASE_URL", TEST_URL);
    vi.stubEnv("SUPABASE_SECRET_KEY", "key-of-test");
    vi.stubEnv("SUPABASE_TARGET_ENV", "test");
  });

  afterEach(() => {
    setDatabaseTargetFetch(async (url) => ({ status: url === `${TEST_URL}/auth/v1/health` ? 200 : 401 }));
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    setDatabaseTargetReporter((err) => console.error(String(err)));
  });

  it("returns null without any check when Supabase is not configured", async () => {
    vi.stubEnv("SUPABASE_URL", "");
    const { calls } = stubHealth(() => 200);
    expect(await getSupabaseAdmin()).toBeNull();
    expect(calls).toHaveLength(0);
  });

  it("checks the target once per process for a verified URL and key", async () => {
    const { calls } = stubHealth((host) => (host === `${TEST_REF}.supabase.co` ? 200 : 401));
    await getSupabaseAdmin();
    await getSupabaseAdmin();
    expect(calls.filter((u) => u.endsWith("/auth/v1/health"))).toHaveLength(1);
    expect(reported).toHaveLength(0);
  });

  it("checks again when the selected target changes in the same process", async () => {
    // A key no earlier test verified, so the verified-pair cache is not already warm for this (URL, key).
    vi.stubEnv("SUPABASE_SECRET_KEY", "key-target-change");
    stubHealth((host) => (host === `${TEST_REF}.supabase.co` ? 200 : 401));
    expect(await getSupabaseAdmin()).not.toBeNull();
    vi.stubEnv("SUPABASE_TARGET_ENV", "production");
    await expect(getSupabaseAdmin()).rejects.toThrow(/url_ref_mismatch/);
  });

  it("refuses a production URL when the test target is selected, reports it, and sends no key", async () => {
    vi.stubEnv("SUPABASE_URL", `https://${PROD_REF}.supabase.co`);
    const { calls } = stubHealth(() => 200);
    await expect(getSupabaseAdmin()).rejects.toThrow(/url_ref_mismatch/);
    expect(calls).toHaveLength(0);
    expect(reported).toHaveLength(1);
  });

  it("does not cache a refusal: a fixed key is checked again and accepted", async () => {
    // A key no earlier test verified: the verified-pair cache is per process, so a reused key would hit the cache.
    vi.stubEnv("SUPABASE_SECRET_KEY", "key-after-fix");
    let accept = false;
    const { calls } = stubHealth(() => (accept ? 200 : 401));
    await expect(getSupabaseAdmin()).rejects.toThrow(/key_rejected/);
    accept = true;
    expect(await getSupabaseAdmin()).not.toBeNull();
    expect(calls.filter((u) => u.endsWith("/auth/v1/health"))).toHaveLength(2);
    expect(reported).toHaveLength(1);
  });

  it("a synchronous refusal is reported on every call and never served from the cache", async () => {
    // An unset selector refuses before any await. Each call must refuse, and each must be reported: a cached refusal would
    // silence every repeat alert after the first.
    vi.stubEnv("SUPABASE_TARGET_ENV", "");
    stubHealth(() => 200);
    await expect(getSupabaseAdmin()).rejects.toThrow(/target_env_unset/);
    await expect(getSupabaseAdmin()).rejects.toThrow(/target_env_unset/);
    expect(reported).toHaveLength(2);
  });

  it("reports a non-refusal failure too, such as a missing registry section, and rethrows it", async () => {
    vi.doMock("../src/settings_registry", () => ({ GLOBAL: { payments: {} } }));
    vi.resetModules();
    const fresh = await import("../src/supabase_admin");
    fresh.setDatabaseTargetReporter((err) => reported.push(err));
    await expect(fresh.getSupabaseAdmin()).rejects.toThrow(TypeError);
    expect(reported).toHaveLength(1);
    vi.doUnmock("../src/settings_registry");
  });
});

describe("database target: concurrency, key rotation, callers and transport", () => {
  let reported: unknown[];

  beforeEach(() => {
    reported = [];
    setDatabaseTargetReporter((err) => reported.push(err));
    vi.stubEnv("SUPABASE_URL", TEST_URL);
    vi.stubEnv("SUPABASE_TARGET_ENV", "test");
  });

  afterEach(() => {
    setDatabaseTargetFetch(async (url) => ({ status: url === `${TEST_URL}/auth/v1/health` ? 200 : 401 }));
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    setDatabaseTargetReporter((err) => console.error(String(err)));
  });

  it("two simultaneous calls share one health check", async () => {
    vi.stubEnv("SUPABASE_SECRET_KEY", "key-concurrent");
    const { calls } = stubHealth((host) => (host === `${TEST_REF}.supabase.co` ? 200 : 401));
    const [a, b] = await Promise.all([getSupabaseAdmin(), getSupabaseAdmin()]);
    expect(a).not.toBeNull();
    expect(b).not.toBeNull();
    expect(calls.filter((u) => u.endsWith("/auth/v1/health"))).toHaveLength(1);
  });

  it("a rotated key on an already verified URL is checked again and refused", async () => {
    vi.stubEnv("SUPABASE_SECRET_KEY", "key-rot-a");
    const { calls } = stubHealth((_host, key) => (key === "key-rot-a" ? 200 : 401));
    expect(await getSupabaseAdmin()).not.toBeNull();
    vi.stubEnv("SUPABASE_SECRET_KEY", "key-rot-b");
    await expect(getSupabaseAdmin()).rejects.toThrow(/key_rejected/);
    expect(calls.filter((u) => u.endsWith("/auth/v1/health"))).toHaveLength(2);
    expect(reported).toHaveLength(1);
  });

  it("assertDatabaseTarget refuses an empty URL or key, reports it, and sends no request", async () => {
    const { calls } = stubHealth(() => 200);
    await expect(assertDatabaseTarget("", "key-of-test")).rejects.toThrow(/url_missing/);
    await expect(assertDatabaseTarget(TEST_URL, "")).rejects.toThrow(/key_missing/);
    expect(calls).toHaveLength(0);
    expect(reported).toHaveLength(2);
  });

  it("the default transport reads only the status and cancels the body", async () => {
    const cancel = vi.fn(async () => {});
    const fetchSpy = vi.fn(async () => ({ status: 200, body: { cancel } }));
    vi.stubGlobal("fetch", fetchSpy);
    expect(await defaultTargetFetch(`${TEST_URL}/auth/v1/health`, { headers: { apikey: "k" } })).toEqual({ status: 200 });
    expect(fetchSpy).toHaveBeenCalledWith(`${TEST_URL}/auth/v1/health`, { headers: { apikey: "k" } });
    expect(cancel).toHaveBeenCalledTimes(1);
  });
});

describe("getSupabaseAdmin without a secret key", () => {
  it("returns null with no check and no request when SUPABASE_SECRET_KEY is empty", async () => {
    vi.stubEnv("SUPABASE_URL", TEST_URL);
    vi.stubEnv("SUPABASE_SECRET_KEY", "");
    const { calls } = stubHealth(() => 200);
    expect(await getSupabaseAdmin()).toBeNull();
    expect(calls).toHaveLength(0);
    vi.unstubAllEnvs();
  });
});
