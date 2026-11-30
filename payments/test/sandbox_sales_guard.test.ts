import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { createHmac } from "node:crypto";
import { fungiesProvider } from "../src/providers/fungies.ts";
import { sandboxSalesAllowed, TEST_SUPABASE_PROJECT_REF } from "../src/settings_registry.ts";

const SECRET = "unit-test-hmac-key-not-a-real-secret";
const TEST_SUPABASE_URL = `https://${TEST_SUPABASE_PROJECT_REF}.supabase.co`;
const OTHER_SUPABASE_URL = "https://fmagztnfcfqpeqmwdsbu.supabase.co";

function signedSale(testMode: boolean): { raw: Buffer; headers: Record<string, string> } {
  const body = {
    id: "evt_sandbox_guard_1",
    type: "payment_success",
    testMode,
    data: {
      items: [{ customFields: { product_id: "p1" } }],
      payment: { id: "pay_guard_1", value: 3900, currency: "USD", currencyDecimals: 2, createdAt: 1759000000000 },
      user: { email: "buyer@example.com" },
    },
  };
  const raw = Buffer.from(JSON.stringify(body), "utf8");
  const sig = createHmac("sha256", SECRET).update(raw).digest("hex");
  return { raw, headers: { "x-fngs-signature": `sha256_${sig}` } };
}

function parseSale(testMode: boolean) {
  const { raw, headers } = signedSale(testMode);
  return fungiesProvider.parseWebhook(headers, raw, SECRET);
}

beforeEach(() => {
  vi.stubEnv("FUNGIES_WEBHOOK_SECRET", SECRET);
  vi.stubEnv("VERCEL_ENV", "");
  vi.stubEnv("SUPABASE_URL", "");
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("sandboxSalesAllowed", () => {
  it("returns true for preview + matching Supabase project ref", () => {
    expect(sandboxSalesAllowed({ VERCEL_ENV: "preview", SUPABASE_URL: TEST_SUPABASE_URL })).toBe(true);
  });

  it("returns false for preview + different Supabase project ref", () => {
    expect(sandboxSalesAllowed({ VERCEL_ENV: "preview", SUPABASE_URL: OTHER_SUPABASE_URL })).toBe(false);
  });

  it("returns false for preview + missing SUPABASE_URL", () => {
    expect(sandboxSalesAllowed({ VERCEL_ENV: "preview" })).toBe(false);
    expect(sandboxSalesAllowed({ VERCEL_ENV: "preview", SUPABASE_URL: "" })).toBe(false);
  });

  // A host that only STARTS with the test ref is a different host: the gate must match the whole hostname.
  it("returns false for preview + a lookalike host that begins with the test ref", () => {
    expect(sandboxSalesAllowed({ VERCEL_ENV: "preview", SUPABASE_URL: `https://${TEST_SUPABASE_PROJECT_REF}.attacker.example` })).toBe(false);
    expect(sandboxSalesAllowed({ VERCEL_ENV: "preview", SUPABASE_URL: `https://${TEST_SUPABASE_PROJECT_REF}.supabase.co.attacker.example` })).toBe(false);
  });

  it("returns false for preview + unparseable SUPABASE_URL", () => {
    expect(sandboxSalesAllowed({ VERCEL_ENV: "preview", SUPABASE_URL: "not-a-valid-url" })).toBe(false);
  });

  it("returns false for production even with matching Supabase project ref", () => {
    expect(sandboxSalesAllowed({ VERCEL_ENV: "production", SUPABASE_URL: TEST_SUPABASE_URL })).toBe(false);
  });

  it("returns false for unset VERCEL_ENV even with matching Supabase project ref", () => {
    expect(sandboxSalesAllowed({ SUPABASE_URL: TEST_SUPABASE_URL })).toBe(false);
    expect(sandboxSalesAllowed({ VERCEL_ENV: "", SUPABASE_URL: TEST_SUPABASE_URL })).toBe(false);
  });
});

describe("fungies sandbox sales guard", () => {
  it("preview + matching ref accepts testMode=true sale as provider_mode 'sandbox'", () => {
    vi.stubEnv("VERCEL_ENV", "preview");
    vi.stubEnv("SUPABASE_URL", TEST_SUPABASE_URL);
    const r = parseSale(true);
    expect(r.ok).toBe(true);
    if (!r.ok || !("sale" in r)) throw new Error("expected sale");
    expect(r.sale.provider_mode).toBe("sandbox");
  });

  it("preview + different ref refuses testMode=true sale with 202", () => {
    vi.stubEnv("VERCEL_ENV", "preview");
    vi.stubEnv("SUPABASE_URL", OTHER_SUPABASE_URL);
    const r = parseSale(true);
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error("expected refusal");
    expect(r.status).toBe(202);
  });

  it("preview + missing SUPABASE_URL refuses testMode=true sale with 202", () => {
    vi.stubEnv("VERCEL_ENV", "preview");
    vi.stubEnv("SUPABASE_URL", "");
    const r = parseSale(true);
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error("expected refusal");
    expect(r.status).toBe(202);
  });

  it("production + matching ref refuses testMode=true sale with 202", () => {
    vi.stubEnv("VERCEL_ENV", "production");
    vi.stubEnv("SUPABASE_URL", TEST_SUPABASE_URL);
    const r = parseSale(true);
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error("expected refusal");
    expect(r.status).toBe(202);
  });

  it("unset VERCEL_ENV + matching ref refuses testMode=true sale with 202", () => {
    vi.stubEnv("VERCEL_ENV", "");
    vi.stubEnv("SUPABASE_URL", TEST_SUPABASE_URL);
    const r = parseSale(true);
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error("expected refusal");
    expect(r.status).toBe(202);
  });
});
