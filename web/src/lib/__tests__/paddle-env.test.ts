// Branch coverage for web/src/lib/paddle-env.ts. One universal rule (ADR-0078): the environment is read from
// NEXT_PUBLIC_PADDLE_ENVIRONMENT alone. The deployment never refuses sandbox, and blank tokens resolve to null.
import { describe, it, expect, vi, afterEach } from "vitest";
import { paddleClientToken, resolvePaddleEnvironment } from "../paddle-env";

describe("resolvePaddleEnvironment", () => {
  afterEach(() => vi.unstubAllEnvs());

  it.each<[string, string | undefined]>([
    ["undefined (not set)", undefined],
    ["empty string", ""],
    ["wrong case", "Sandbox"],
    ["unknown value", "staging"],
  ])("raw = %s → ok:false (must be exactly sandbox or production)", (_label, raw) => {
    const res = resolvePaddleEnvironment(raw);
    expect(res.ok).toBe(false);
    expect(res.ok ? null : res.reason).toBe("NEXT_PUBLIC_PADDLE_ENVIRONMENT must be sandbox or production");
  });

  it("raw=sandbox → ok:true sandbox, on any deployment", () => {
    vi.stubEnv("NEXT_PUBLIC_VERCEL_ENV", "production");
    expect(resolvePaddleEnvironment("sandbox")).toEqual({ ok: true, env: "sandbox" });
    expect(resolvePaddleEnvironment("sandbox")).toEqual({ ok: true, env: "sandbox" });
  });

  it("raw=production → ok:true production", () => {
    expect(resolvePaddleEnvironment("production")).toEqual({ ok: true, env: "production" });
  });

});

describe("paddleClientToken", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("returns null when unset", () => {
    vi.stubEnv("NEXT_PUBLIC_PADDLE_CLIENT_TOKEN", "");
    expect(paddleClientToken()).toBeNull();
  });

  it("returns null when empty or whitespace-only", () => {
    vi.stubEnv("NEXT_PUBLIC_PADDLE_CLIENT_TOKEN", "");
    expect(paddleClientToken()).toBeNull();
    vi.stubEnv("NEXT_PUBLIC_PADDLE_CLIENT_TOKEN", "   ");
    expect(paddleClientToken()).toBeNull();
  });

  it("returns the trimmed token", () => {
    vi.stubEnv("NEXT_PUBLIC_PADDLE_CLIENT_TOKEN", "  tok_123  ");
    expect(paddleClientToken()).toBe("tok_123");
  });
});
