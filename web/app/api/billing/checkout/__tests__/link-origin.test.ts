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

async function successUrl(env: Record<string, string>, railQuery = ""): Promise<string | null> {
  vi.spyOn(console, "error").mockImplementation(() => {});
  for (const [k, v] of Object.entries({ DELIVERY_DOWNLOAD_ORIGIN: "", PAYMENTS_SANDBOX_DATABASE_REF: SANDBOX_REF, ...env })) vi.stubEnv(k, v);
  vi.resetModules();
  const { buildCheckoutRedirectUrl } = await import("../checkout-helpers");
  const rail = { provider: "creem", weight: 100, checkout_url: `https://creem.io/test/payment/prod_1${railQuery}`, active: true };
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

  it("drops a live return URL preset on the rail's link when the sandbox has no origin", async () => {
    expect(await successUrl({ SUPABASE_URL: SANDBOX_DB }, "?success_url=https%3A%2F%2Fexpanpress.com%2Fbooks%2Fduane%2Fthanks")).toBeNull();
  });

  it("replaces a live return URL preset on the rail's link with the sandbox's own", async () => {
    const env = { SUPABASE_URL: SANDBOX_DB, DELIVERY_DOWNLOAD_ORIGIN: "https://hex-pay-sandbox.vercel.app" };
    expect(await successUrl(env, "?success_url=https%3A%2F%2Fexpanpress.com%2Fbooks%2Fduane%2Fthanks")).toBe("https://hex-pay-sandbox.vercel.app/books/duane/thanks");
  });

  it.each([
    ["dropped on the sandbox database", SANDBOX_DB, null],
    ["kept on the live database", "https://hywqftbcjhfjegypzpzd.supabase.co", "https://expanpress.com/custom"],
  ])("a preset return URL is %s when nothing else is added to the link", async (_name, database, want) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    for (const [k, v] of Object.entries({ PAYMENTS_SANDBOX_DATABASE_REF: SANDBOX_REF, SUPABASE_URL: database })) vi.stubEnv(k, v);
    vi.resetModules();
    const { PAYMENT_PROVIDERS } = await import("../../../../../../payments/src/settings_registry");
    PAYMENT_PROVIDERS.creem = { ...PAYMENT_PROVIDERS.creem, metadata_product_id_param: "", theme_param: "" };
    const { buildCheckoutRedirectUrl } = await import("../checkout-helpers");
    const rail = { provider: "creem", weight: 100, checkout_url: "https://creem.io/test/payment/prod_1?success_url=https%3A%2F%2Fexpanpress.com%2Fcustom", active: true };
    const url = buildCheckoutRedirectUrl(rail as never, { id: "p1" } as never, undefined, "", { email: undefined, consent: undefined } as never);
    expect(new URL(url).searchParams.get("success_url")).toBe(want);
  });

  it("keeps a preset return URL on the live database", async () => {
    const env = { SUPABASE_URL: "https://hywqftbcjhfjegypzpzd.supabase.co" };
    expect(await successUrl(env, "?success_url=https%3A%2F%2Fexpanpress.com%2Fcustom")).toBe("https://expanpress.com/custom");
  });

  it.each([
    ["left out", {}, undefined],
    ["the sandbox's own", { DELIVERY_DOWNLOAD_ORIGIN: "https://hex-pay-sandbox.vercel.app" }, "https://hex-pay-sandbox.vercel.app/books/duane/thanks"],
  ])("the Paddle overlay's return URL on the sandbox database is %s", async (_name, env, want) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    for (const [k, v] of Object.entries({ DELIVERY_DOWNLOAD_ORIGIN: "", PAYMENTS_SANDBOX_DATABASE_REF: SANDBOX_REF, SUPABASE_URL: SANDBOX_DB, ...env })) vi.stubEnv(k, v);
    vi.resetModules();
    const { buildPaddleOverlayPayload } = await import("../../../../../src/lib/paddle-overlay-server");
    const payload = buildPaddleOverlayPayload({ priceId: "pri_1", creatorHandle: "duane", orderRef: "", buyerConsent: false });
    expect(payload.settings.successUrl).toBe(want);
  });
});
