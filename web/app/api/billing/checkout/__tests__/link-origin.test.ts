import { afterEach, describe, expect, it, vi } from "vitest";

// PR 187 review F-01: a sandbox deployment that still names the live host sends the provider no return URL, so a sandbox buyer
// never lands on the live site. Every other deployment keeps its thank-you return.
const SANDBOX_REF = "wmagphohfsbjolssqctf";
const SANDBOX_DB = `https://${SANDBOX_REF}.supabase.co`;

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
  vi.restoreAllMocks();
});

async function successUrl(env: Record<string, string>): Promise<string | null> {
  vi.spyOn(console, "error").mockImplementation(() => {});
  for (const [k, v] of Object.entries({ DELIVERY_DOWNLOAD_ORIGIN: "", PAYMENTS_SANDBOX_DATABASE_REF: SANDBOX_REF, ...env })) vi.stubEnv(k, v);
  vi.resetModules();
  const { buildCheckoutRedirectUrl } = await import("../checkout-helpers");
  const rail = { provider: "creem", weight: 100, checkout_url: "https://creem.io/test/payment/prod_1", active: true };
  const product = { id: "11111111-1111-4111-8111-111111111111", store_product_id: "store_1" };
  const url = buildCheckoutRedirectUrl(rail as never, product as never, "duane", "", { email: undefined, consent: undefined } as never);
  return new URL(url).searchParams.get("success_url");
}

describe("thank-you return URL per deployment", () => {
  it("is left out on the sandbox database when no origin of its own is set", async () => {
    expect(await successUrl({ SUPABASE_URL: SANDBOX_DB })).toBeNull();
  });

  it("points at the sandbox's own origin when set", async () => {
    expect(await successUrl({ SUPABASE_URL: SANDBOX_DB, DELIVERY_DOWNLOAD_ORIGIN: "https://hex-pay-sandbox.vercel.app" })).toBe(
      "https://hex-pay-sandbox.vercel.app/books/duane/thanks",
    );
  });

  it("stays on the live origin on the production database, even with a stray sandbox ref", async () => {
    expect(await successUrl({ SUPABASE_URL: "https://hywqftbcjhfjegypzpzd.supabase.co" })).toBe("https://expanpress.com/books/duane/thanks");
  });
});
