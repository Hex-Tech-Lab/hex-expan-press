import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { fetchCheckoutProduct } from "../../../../src/components/storefront/storefront";
import { reportPaymentFault } from "../../../../../payments/src/fault_reporter";
import CheckoutPage from "../page";

// On pay-test the checkout route refuses a rail whose provider is not in sandbox mode or whose URL is not on that provider's own
// sandbox host. The page must count only the rails that gate passes, or it offers a buy form that always answers 403 (cubic P2, PR 174).

// A live sale also needs the provider's verification to have passed; the real config says not yet.
// These cases imitate a live site without its mail and lock settings. What happens without them: payments/test/delivery_gaps.test.ts.
vi.mock("../../../../../payments/src/delivery_gaps", () => ({ deliveryGaps: () => [] }));

vi.mock("../../../../../payments/config/routing", async (importOriginal) => {
  const { everyProviderRouted } = await import("../../../api/billing/checkout/__tests__/support/provider_in_mode");
  return everyProviderRouted(await importOriginal<typeof import("../../../../../payments/config/routing")>());
});

vi.mock("server-only", () => ({}));
// These cases are about something else: every book here may be sold (payments/test/sale_block.test.ts has the rule).
vi.mock("../../../../../payments/src/sale_block", () => ({ saleBlock: async () => ({ checked: true, reason: null }) }));
vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));
vi.mock("../../../../../payments/src/fault_reporter", () => ({ reportPaymentFault: vi.fn() }));
vi.mock("../../../../src/components/storefront/buyer-email-step", () => ({ BuyerEmailStep: "BuyerEmailStep" }));
vi.mock("next/navigation", () => ({ notFound: vi.fn(() => { throw new Error("NEXT_NOT_FOUND"); }) }));

const requestHeaders = vi.hoisted(() => ({ host: "pay-test.expanpress.com" as string | null, forwardedHost: null as string | null }));
vi.mock("next/headers", () => ({
  headers: async () =>
    new Headers({
      ...(requestHeaders.host ? { host: requestHeaders.host } : {}),
      ...(requestHeaders.forwardedHost ? { "x-forwarded-host": requestHeaders.forwardedHost } : {}),
    }),
}));

const providerMode = vi.hoisted(() => ({ value: "sandbox" as string | undefined }));
vi.mock("../../../../../payments/src/settings_registry", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../../../payments/src/settings_registry")>();
  const { providerInMode } = await import("../../../api/billing/checkout/__tests__/support/provider_in_mode");
  return {
    ...actual,
    paymentProviderSetting: (name: string) => {
      const real = actual.paymentProviderSetting(name);
      return real ? { ...providerInMode(name, real, providerMode.value === "live" ? "live" : "sandbox"), provider_mode: providerMode.value } : undefined;
    },
  };
});

vi.mock("../../../../src/components/storefront/storefront", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../../src/components/storefront/storefront")>();
  return { ...actual, StorefrontFooter: "StorefrontFooter", fetchCheckoutProduct: vi.fn(), isWorkingTitle: () => false, priceOf: () => 39 };
});

type Node = { type?: unknown; props?: Record<string, unknown> } | string | number | boolean | null | undefined | Node[];
function formCount(node: Node): number {
  if (node === null || node === undefined || typeof node !== "object") return 0;
  if (Array.isArray(node)) return node.reduce((n: number, c) => n + formCount(c), 0);
  const el = node as { type?: unknown; props: Record<string, unknown> };
  return (el.type === "BuyerEmailStep" ? 1 : 0) + formCount(el.props.children as Node);
}

const SANDBOX_REF = "pagechk";
function sandboxProduct(checkoutUrl: string) {
  return {
    creator: { handle: "ada", display_name: "Ada", is_house: false },
    usableRails: [{ provider: "whop", weight: 100, checkout_url: checkoutUrl }],
    activeRailCount: 1,
    railKind: "ok",
    product: { id: "p1", title: "Book", slug: "book", description: null, currency: "USD", checkout_mode: "sandbox", paddle_price_id: null, price_usd: "39.00" },
  };
}
const render = () => CheckoutPage({ params: Promise.resolve({ productId: "p1" }), searchParams: Promise.resolve({}) });

beforeEach(() => {
  vi.mocked(fetchCheckoutProduct).mockReset();
  vi.mocked(reportPaymentFault).mockClear();
  vi.stubEnv("PAYMENTS_SANDBOX_CHECKOUT_ENABLED", "true");
  // Live booking (S3) on, so the live-product cases test the origin and credential gates, not the switch (pinned in page.test.ts).
  vi.stubEnv("PAYMENTS_LIVE_BOOKING_ENABLED", "true");
  vi.stubEnv("PAYMENTS_SANDBOX_DATABASE_REF", SANDBOX_REF);
  vi.stubEnv("SUPABASE_URL", `https://${SANDBOX_REF}.supabase.co`);
  vi.stubEnv("VERCEL_ENV", "preview");
  requestHeaders.host = "pay-test.expanpress.com";
  requestHeaders.forwardedHost = null;
  providerMode.value = "sandbox";
});
afterEach(() => vi.unstubAllEnvs());

describe("checkout page on pay-test: the buy form follows the route's origin gate", () => {
  it("shows the form for a sandbox-mode provider on its own sandbox host", async () => {
    vi.mocked(fetchCheckoutProduct).mockResolvedValue(sandboxProduct("https://sandbox.whop.com/checkout/plan_1") as never);
    expect(formCount((await render()) as unknown as Node)).toBe(1);
  });

  it("shows no form when the provider is not in sandbox mode", async () => {
    providerMode.value = "live";
    vi.mocked(fetchCheckoutProduct).mockResolvedValue(sandboxProduct("https://sandbox.whop.com/checkout/plan_1") as never);
    expect(formCount((await render()) as unknown as Node)).toBe(0);
  });

  it("shows no form when the rail URL is not on the provider's sandbox host", async () => {
    vi.mocked(fetchCheckoutProduct).mockResolvedValue(sandboxProduct("https://whop.com/checkout/sandbox-plan_1") as never);
    expect(formCount((await render()) as unknown as Node)).toBe(0);
  });

  // Review F-01 (PR 174): a live product on pay-test was purchasable, so the form rendered, and the route then answered 403.
  it("shows no form for a live product on pay-test (the route refuses it before any rail)", async () => {
    const live = sandboxProduct("https://whop.com/checkout/plan_live");
    live.product = { ...live.product, checkout_mode: "live" };
    vi.mocked(fetchCheckoutProduct).mockResolvedValue(live as never);
    expect(formCount((await render()) as unknown as Node)).toBe(0);
  });

  // PR 178 review (Sourcery): suppressing the form for a live product that has usable rails must be reported, as the route reports
  // its refusal. Without this the buyer sees no form and no operator sees a fault.
  it("reports the product-level refusal when it suppresses a live product that has usable rails on pay-test", async () => {
    const live = sandboxProduct("https://whop.com/checkout/plan_live");
    live.product = { ...live.product, checkout_mode: "live" };
    vi.mocked(fetchCheckoutProduct).mockResolvedValue(live as never);
    await render();
    expect(reportPaymentFault).toHaveBeenCalledTimes(1);
    expect(reportPaymentFault).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ area: "billing.checkout", tags: expect.objectContaining({ path: "live_product_on_sandbox_origin" }) }),
    );
  });

  // PR 178 cubic review: when the origin gate drops every usable rail, the empty form must still be reported.
  it("reports when the origin gate refuses every usable rail on pay-test (the form is empty)", async () => {
    providerMode.value = "live";
    vi.mocked(fetchCheckoutProduct).mockResolvedValue(sandboxProduct("https://sandbox.whop.com/checkout/plan_1") as never);
    expect(formCount((await render()) as unknown as Node)).toBe(0);
    expect(reportPaymentFault).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ area: "billing.checkout", tags: expect.objectContaining({ path: "rails_refused_on_sandbox_origin" }) }),
    );
  });

  it("does not report the suppression when there is no usable rail (the no-rail report covers it)", async () => {
    const live = sandboxProduct("https://whop.com/checkout/plan_live");
    live.product = { ...live.product, checkout_mode: "live" };
    live.usableRails = [];
    vi.mocked(fetchCheckoutProduct).mockResolvedValue(live as never);
    await render();
    expect(reportPaymentFault).not.toHaveBeenCalled();
  });

  it("still shows the form for the same live product on the live origin (pay)", async () => {
    providerMode.value = "live";
    requestHeaders.host = "pay.expanpress.com";
    const live = sandboxProduct("https://whop.com/checkout/plan_live");
    live.product = { ...live.product, checkout_mode: "live" };
    vi.mocked(fetchCheckoutProduct).mockResolvedValue(live as never);
    expect(formCount((await render()) as unknown as Node)).toBe(1);
  });

  it("applies no origin gate on another host, as the route does", async () => {
    requestHeaders.host = "preview.expanpress.vercel.app";
    vi.mocked(fetchCheckoutProduct).mockResolvedValue(sandboxProduct("https://whop.com/checkout/plan_1") as never);
    expect(formCount((await render()) as unknown as Node)).toBe(1);
  });

  it.each([
    ["the provider's credentials are sandbox ones", "sandbox", "set", "live_provider_not_ready"],
    ["the live webhook secret is empty", "live", "", "rail_credential_mode_mismatch"],
  ])("shows no form and reports it for a live product when %s", async (_case, mode, secret, path) => {
    requestHeaders.host = "pay.expanpress.com";
    providerMode.value = mode;
    vi.stubEnv(`WHOP_${mode.toUpperCase()}_WEBHOOK_SECRET`, secret);
    const live = sandboxProduct("https://whop.com/checkout/plan_live");
    live.product = { ...live.product, checkout_mode: "live" };
    vi.mocked(fetchCheckoutProduct).mockResolvedValue(live as never);
    expect(formCount((await render()) as unknown as Node)).toBe(0);
    expect(reportPaymentFault).toHaveBeenCalledTimes(1);
    expect(reportPaymentFault).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ level: "error", tags: { path, surface: "checkout_page" } }),
    );
  });

  it("shows no form and reports it when the routing uses none of the product's providers", async () => {
    requestHeaders.host = "preview.expanpress.vercel.app";
    const fixture = sandboxProduct("https://sandbox.example/plan_1");
    fixture.usableRails = fixture.usableRails.map((rail) => ({ ...rail, provider: "polar" }));
    vi.mocked(fetchCheckoutProduct).mockResolvedValue(fixture as never);
    expect(formCount((await render()) as unknown as Node)).toBe(0);
    expect(reportPaymentFault).toHaveBeenCalledTimes(1);
    expect(reportPaymentFault).toHaveBeenCalledWith(expect.any(Error), expect.objectContaining({ level: "error", tags: { path: "no_routed_rail", surface: "checkout_page" } }));
  });

  it.each(["pay-test.expanpress.com", "preview.expanpress.vercel.app"])("shows no form and reports it for a sandbox product on %s when the sandbox webhook secret is empty", async (host) => {
    requestHeaders.host = host;
    providerMode.value = "sandbox";
    vi.stubEnv("WHOP_SANDBOX_WEBHOOK_SECRET", "");
    vi.mocked(fetchCheckoutProduct).mockResolvedValue(sandboxProduct("https://sandbox.whop.com/checkout/plan_1") as never);
    expect(formCount((await render()) as unknown as Node)).toBe(0);
    expect(reportPaymentFault).toHaveBeenCalledExactlyOnceWith(
      expect.any(Error),
      expect.objectContaining({ level: "error", tags: { path: "rail_credential_mode_mismatch", surface: "checkout_page" } }),
    );
  });

  // PR 178 review (forwarded-host parity): a pay-test x-forwarded-host wins over a live Host, on the page as on the route. A live
  // product there gets no form and is reported, so the page never offers a checkout the route would refuse.
  it("treats a pay-test x-forwarded-host as pay-test when Host names the live origin, as the route does", async () => {
    requestHeaders.host = "pay.expanpress.com";
    requestHeaders.forwardedHost = "pay-test.expanpress.com";
    const live = sandboxProduct("https://whop.com/checkout/plan_live");
    live.product = { ...live.product, checkout_mode: "live" };
    vi.mocked(fetchCheckoutProduct).mockResolvedValue(live as never);
    expect(formCount((await render()) as unknown as Node)).toBe(0);
    expect(reportPaymentFault).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ tags: expect.objectContaining({ path: "live_product_on_sandbox_origin" }) }),
    );
  });

  it("does not treat a lookalike x-forwarded-host as pay-test: the live origin keeps its form", async () => {
    providerMode.value = "live";
    requestHeaders.host = "pay.expanpress.com";
    requestHeaders.forwardedHost = "evil-pay-test.expanpress.com";
    const live = sandboxProduct("https://whop.com/checkout/plan_live");
    live.product = { ...live.product, checkout_mode: "live" };
    vi.mocked(fetchCheckoutProduct).mockResolvedValue(live as never);
    expect(formCount((await render()) as unknown as Node)).toBe(1);
    expect(reportPaymentFault).not.toHaveBeenCalled();
  });
});
