import { renderToStaticMarkup } from "react-dom/server";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { fetchCheckoutProduct } from "../../../../src/components/storefront/storefront";
import { ATTRIBUTION_KEYS } from "../../../../src/lib/attribution";
import { paddleOverlayConfig } from "../../../../src/lib/paddle-overlay-server";
import { GLOBAL, emailAgainLine } from "../../../../../payments/src/settings_registry";
import * as Sentry from "@sentry/nextjs";
import CheckoutPage from "../page";

// Every provider has live credentials here; the refusal without them is tested in page_sandbox_origin.test.ts.
vi.mock("../../../../../payments/src/settings_registry", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../../../payments/src/settings_registry")>();
  const { providerInMode } = await import("../../../api/billing/checkout/__tests__/support/provider_in_mode");
  return { ...actual, paymentProviderSetting: (name: string) => providerInMode(name, actual.paymentProviderSetting(name), "live") };
});

// A live sale also needs the provider's verification to have passed; the real config says not yet.
vi.mock("../../../../../payments/config/routing", async (importOriginal) => {
  const { everyProviderRouted } = await import("../../../api/billing/checkout/__tests__/support/provider_in_mode");
  return everyProviderRouted(await importOriginal<typeof import("../../../../../payments/config/routing")>());
});

// "server-only" throws outside the react-server condition; stub it so this file loads under any runner (as the sibling page tests do).
vi.mock("server-only", () => ({}));

const block = vi.hoisted(() => ({ saleBlock: vi.fn() }));
vi.mock("../../../../../payments/src/sale_block", () => block);

// The page reads the request host for every product (the pay-test origin gate, PR 174). These cases run on the live origin.
vi.mock("next/headers", () => ({
  headers: async () => new Headers({ host: "pay.expanpress.com" }),
}));

// No active rail, or only switched-off rails, is the designed "Coming soon" state and is not reported to Sentry. An active enabled rail that is not usable is an outage and is reported.
vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));

// Money-path branches of the pay-domain checkout page: a live product renders the single-hop
// BuyerEmailStep POST form, a gated product gets the disabled notice and no form, and an
// unknown product must not render a checkout at all.

vi.mock("../../../../src/components/storefront/storefront", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../../src/components/storefront/storefront")>();
  return {
    ...actual,
    NOINDEX: { index: false },
    StorefrontFooter: "StorefrontFooter",
    fetchCheckoutProduct: vi.fn(),
    isWorkingTitle: () => false,
    priceOf: () => 39,
  };
});

vi.mock("../../../../src/components/storefront/buyer-email-step", () => ({ BuyerEmailStep: "BuyerEmailStep" }));

vi.mock("next/navigation", () => ({
  notFound: vi.fn(() => {
    throw new Error("NEXT_NOT_FOUND");
  }),
}));

type Node = { type?: unknown; props?: Record<string, unknown> } | string | number | boolean | null | undefined | Node[];

// Visit every React element in the rendered tree (elements are plain objects with type and props).
function walk(node: Node, visit: (el: { type?: unknown; props: Record<string, unknown> }) => void): void {
  if (node === null || node === undefined || typeof node !== "object") return;
  if (Array.isArray(node)) {
    node.forEach((n) => walk(n, visit));
    return;
  }
  const el = node as { type?: unknown; props: Record<string, unknown> };
  visit(el);
  walk(el.props.children as Node, visit);
}

/** Usable rails as the shared resolver returns them: the named provider first, then a second provider for count two. */
function usableRailsFixture(provider: string | null | undefined, count: number) {
  if (!provider) return [];
  return Array.from({ length: count }, (_, i) => ({
    provider: i === 0 ? provider : "creem",
    weight: 100 - i,
    checkout_url: "https://buy.example/rail",
  }));
}

function product(
  over: Record<string, unknown> = {},
  extra: { displayName?: string; isHouse?: boolean; railProvider?: string | null; activeRailCount?: number; railKind?: "ok" | "malformed" } = {},
) {
  const railProvider = "railProvider" in extra ? extra.railProvider : "paddle";
  return {
    creator: { handle: "ada", display_name: extra.displayName ?? "Ada", is_house: extra.isHouse ?? false },
    usableRails: usableRailsFixture(railProvider, extra.activeRailCount ?? (railProvider === null ? 0 : 1)),
    activeRailCount: extra.activeRailCount ?? (railProvider === null ? 0 : 1),
    railKind: extra.railKind ?? "ok",
    product: {
      id: "p1",
      title: "Book",
      slug: "book",
      description: null,
      currency: "USD",
      checkout_mode: "live",
      paddle_price_id: null,
      price_usd: "39.00",
      ...over,
    },
  };
}

const render = (productId: string, sp: Record<string, string> = {}) =>
  CheckoutPage({
    params: Promise.resolve({ productId }),
    searchParams: Promise.resolve(sp),
  });

beforeEach(() => {
  vi.mocked(fetchCheckoutProduct).mockReset();
  block.saleBlock.mockReset().mockResolvedValue({ checked: true, reason: null });
  // Live booking (S3) is on in these cases; the switched-off page is pinned in its own describe block below.
  vi.stubEnv("PAYMENTS_LIVE_BOOKING_ENABLED", "true");
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("checkout page: single-hop BuyerEmailStep branch", () => {
  it("live product renders BuyerEmailStep posting to /api/billing/checkout with productId", async () => {
    vi.mocked(fetchCheckoutProduct).mockResolvedValue(product() as never);
    const tree = await render("p1");
    const steps: Array<Record<string, unknown>> = [];
    walk(tree as unknown as Node, (el) => {
      if (el.type === "BuyerEmailStep") steps.push(el.props);
    });
    expect(steps).toHaveLength(1);
    expect(steps[0]).toMatchObject({
      action: "/api/billing/checkout",
      productId: "p1",
      initialAttribution: {},
    });
  });

  it("forwards attribution parameters from searchParams into initialAttribution", async () => {
    vi.mocked(fetchCheckoutProduct).mockResolvedValue(product() as never);
    const key = Object.keys(ATTRIBUTION_KEYS)[0];
    const tree = await render("p1", { [key]: "abc", buyer_email: "ignored@example.com" });
    const steps: Array<Record<string, unknown>> = [];
    walk(tree as unknown as Node, (el) => {
      if (el.type === "BuyerEmailStep") steps.push(el.props);
    });
    expect(steps).toHaveLength(1);
    expect(steps[0].initialAttribution).toEqual({ [key]: "abc" });
  });

  it("drops empty attribution values rather than forwarding them", async () => {
    vi.mocked(fetchCheckoutProduct).mockResolvedValue(product() as never);
    const key = Object.keys(ATTRIBUTION_KEYS)[0];
    const tree = await render("p1", { [key]: "" });
    const steps: Array<Record<string, unknown>> = [];
    walk(tree as unknown as Node, (el) => {
      if (el.type === "BuyerEmailStep") steps.push(el.props);
    });
    expect(steps).toHaveLength(1);
    expect(steps[0].initialAttribution).toEqual({});
  });
});

describe("checkout page: a book that may not be sold any more", () => {
  it.each([
    ["it may be sold", { checked: true, reason: null }, 1, null],
    ["an agreement or a consent does not stand any more", { checked: true, reason: "required consents (C1/C2/C3) are not all active" }, 0, "it may not be sold: required consents"],
    ["the database gave no answer: the route decides", { checked: false, fault: new Error("down") }, 1, "could not check whether"],
  ])("%s", async (_case, answer, forms, warning) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    block.saleBlock.mockResolvedValue(answer);
    vi.mocked(fetchCheckoutProduct).mockResolvedValue(product() as never);
    const html = renderToStaticMarkup(await render("p1"));
    expect(html.includes("Coming soon")).toBe(forms === 0);
    expect(html.toLowerCase().includes("<buyeremailstep")).toBe(forms === 1);
    expect(block.saleBlock).toHaveBeenCalledExactlyOnceWith({ id: "p1" });
    // reportPaymentFault writes each warning to the console too.
    expect(warn.mock.calls.map(String)).toEqual(warning === null ? [] : [expect.stringContaining(warning)]);
    warn.mockRestore();
  });

  it("a book that gets no form anyway is not asked about", async () => {
    for (const over of [{ checkout_mode: "gated" }, { price_usd: null }]) {
      vi.mocked(fetchCheckoutProduct).mockResolvedValue(product(over) as never);
      await render("p1");
    }
    expect(block.saleBlock).not.toHaveBeenCalled();
  });
});

// Ultrareview finding 1 (PR 206): with live booking (S3) off, the route refuses every live checkout before any rail is read, so the
// page must not offer a form that always fails. Off is the designed state while provider KYC is pending, so nothing is reported.
describe("checkout page: live booking switched off", () => {
  function stepsOf(tree: unknown): Array<Record<string, unknown>> {
    const steps: Array<Record<string, unknown>> = [];
    walk(tree as Node, (el) => {
      if (el.type === "BuyerEmailStep") steps.push(el.props);
    });
    return steps;
  }

  it.each(["false", ""])("PAYMENTS_LIVE_BOOKING_ENABLED=%j: a live product with a usable rail gets no buy form and no report", async (value) => {
    vi.stubEnv("PAYMENTS_LIVE_BOOKING_ENABLED", value);
    vi.mocked(Sentry.captureException).mockClear();
    vi.mocked(fetchCheckoutProduct).mockResolvedValue(product() as never);
    const tree = await render("p1");
    expect(stepsOf(tree)).toHaveLength(0);
    expect(Sentry.captureException).not.toHaveBeenCalled();
  });

  it("the same product gets the form once live booking is on (control)", async () => {
    vi.stubEnv("PAYMENTS_LIVE_BOOKING_ENABLED", "true");
    vi.mocked(fetchCheckoutProduct).mockResolvedValue(product() as never);
    expect(stepsOf(await render("p1"))).toHaveLength(1);
  });

  it("a gated product's page does not read the switches, so a malformed value is not reported from it", async () => {
    vi.stubEnv("PAYMENTS_LIVE_BOOKING_ENABLED", "yes");
    vi.stubEnv("PAYMENTS_SANDBOX_CHECKOUT_ENABLED", "yes");
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.mocked(Sentry.captureException).mockClear();
    vi.mocked(fetchCheckoutProduct).mockResolvedValue(product({ checkout_mode: "gated" }) as never);
    expect(stepsOf(await render("p1"))).toHaveLength(0);
    expect(errors.mock.calls.flat().join(" ")).not.toContain("booking_env_invalid");
    expect(errors.mock.calls.flat().join(" ")).not.toContain("PAYMENTS_LIVE_BOOKING_ENABLED");
    expect(Sentry.captureException).not.toHaveBeenCalled();
  });

  it("the switch does not touch the page's live rule for a sandbox product off pay-test (still no form)", async () => {
    vi.stubEnv("PAYMENTS_LIVE_BOOKING_ENABLED", "true");
    vi.mocked(fetchCheckoutProduct).mockResolvedValue(product({ checkout_mode: "sandbox" }) as never);
    expect(stepsOf(await render("p1"))).toHaveLength(0);
  });
});

describe("checkout page: buyer legal links visibility (LV-03)", () => {
  function footerProps(tree: unknown): Array<Record<string, unknown>> {
    const found: Array<Record<string, unknown>> = [];
    walk(tree as Node, (el) => {
      if (el.type === "StorefrontFooter") found.push(el.props);
    });
    return found;
  }

  it("shows the buyer legal links on a gated (draft) product by default (always_show_buyer_legal=true)", async () => {
    vi.mocked(fetchCheckoutProduct).mockResolvedValue(product({ checkout_mode: "gated" }) as never);
    const footers = footerProps(await render("p1"));
    expect(footers).toHaveLength(1);
    expect(footers[0].showBuyerLegal).toBe(true);
  });

  it("hides the buyer legal links on a gated product only when always_show_buyer_legal is false", async () => {
    const orig = GLOBAL.storefront.always_show_buyer_legal;
    GLOBAL.storefront.always_show_buyer_legal = false;
    try {
      vi.mocked(fetchCheckoutProduct).mockResolvedValue(product({ checkout_mode: "gated" }) as never);
      const footers = footerProps(await render("p1"));
      expect(footers).toHaveLength(1);
      expect(footers[0].showBuyerLegal).toBe(false);
    } finally {
      GLOBAL.storefront.always_show_buyer_legal = orig;
    }
  });

  it("shows the buyer legal links on a live product", async () => {
    vi.mocked(fetchCheckoutProduct).mockResolvedValue(product({ checkout_mode: "live" }) as never);
    const footers = footerProps(await render("p1"));
    expect(footers).toHaveLength(1);
    expect(footers[0].showBuyerLegal).toBe(true);
  });
});

describe("checkout page: gated branch", () => {
  it("gated product renders no BuyerEmailStep and shows the disabled notice", async () => {
    vi.mocked(fetchCheckoutProduct).mockResolvedValue(product({ checkout_mode: "gated" }) as never);
    const tree = await render("p1");
    let emailSteps = 0;
    let gatedNotices = 0;
    walk(tree as unknown as Node, (el) => {
      if (el.type === "BuyerEmailStep") emailSteps += 1;
      if (el.props["data-checkout-mode"] === "gated") gatedNotices += 1;
    });
    expect(emailSteps).toBe(0);
    expect(gatedNotices).toBe(1);
  });

  it("a null checkout_mode also renders no BuyerEmailStep", async () => {
    vi.mocked(fetchCheckoutProduct).mockResolvedValue(product({ checkout_mode: null }) as never);
    const tree = await render("p1");
    let emailSteps = 0;
    walk(tree as unknown as Node, (el) => {
      if (el.type === "BuyerEmailStep") emailSteps += 1;
    });
    expect(emailSteps).toBe(0);
  });
});

describe("checkout page: unpriced product (price_usd null) has no buy form", () => {
  it.each([
    ["null", null],
    ["blank", "  "],
  ])("live product with price_usd %s renders no BuyerEmailStep and the unpriced non-purchasable notice", async (_label, price_usd) => {
    vi.mocked(fetchCheckoutProduct).mockResolvedValue(product({ price_usd }) as never);
    const tree = await render("p1");
    let emailSteps = 0;
    let unpriced = 0;
    walk(tree as unknown as Node, (el) => {
      if (el.type === "BuyerEmailStep") emailSteps += 1;
      if (el.props["data-checkout-mode"] === "unpriced") unpriced += 1;
    });
    expect(emailSteps).toBe(0);
    expect(unpriced).toBe(1);
  });

  it("hands the single usable rail's provider to BuyerEmailStep as railProvider (the label the route pins)", async () => {
    vi.mocked(fetchCheckoutProduct).mockResolvedValue(product({ paddle_price_id: null }, { railProvider: "creem", activeRailCount: 1 }) as never);
    const tree = await render("p1");
    const steps: Array<Record<string, unknown>> = [];
    walk(tree as unknown as Node, (el) => {
      if (el.type === "BuyerEmailStep") steps.push(el.props);
    });
    expect(steps).toHaveLength(1);
    expect(steps[0]!.railProvider).toBe("creem");
  });

  it("two usable rails: BuyerEmailStep gets no railProvider (no merchant of record to pin)", async () => {
    vi.mocked(fetchCheckoutProduct).mockResolvedValue(product({ paddle_price_id: null }, { railProvider: "paddle", activeRailCount: 2 }) as never);
    const tree = await render("p1");
    const steps: Array<Record<string, unknown>> = [];
    walk(tree as unknown as Node, (el) => {
      if (el.type === "BuyerEmailStep") steps.push(el.props);
    });
    expect(steps).toHaveLength(1);
    expect(steps[0]!.railProvider ?? null).toBeNull();
  });

  it("an active enabled rail that is not usable is reported to Sentry; a switched-off or absent rail is not", async () => {
    vi.mocked(Sentry.captureException).mockClear();
    vi.mocked(fetchCheckoutProduct).mockResolvedValue(product({ price_usd: "39.00" }, { railProvider: null, activeRailCount: 1 }) as never);
    await render("p1");
    expect(Sentry.captureException).toHaveBeenCalledTimes(1);

    vi.mocked(Sentry.captureException).mockClear();
    vi.mocked(fetchCheckoutProduct).mockResolvedValue(product({ price_usd: "39.00" }, { railProvider: null, activeRailCount: 0 }) as never);
    await render("p1");
    expect(Sentry.captureException).not.toHaveBeenCalled();
  });

  it("a malformed rail set is not reported again by the page: no no_active_rail capture even with activeRailCount above zero", async () => {
    vi.mocked(Sentry.captureException).mockClear();
    vi.mocked(fetchCheckoutProduct).mockResolvedValue(
      product({ price_usd: "39.00" }, { railProvider: null, activeRailCount: 1, railKind: "malformed" }) as never,
    );
    await render("p1");
    expect(Sentry.captureException).not.toHaveBeenCalled();
  });

  it("live product with a set price but no usable rail is labelled no_rail, not unpriced", async () => {
    vi.mocked(Sentry.captureException).mockClear();
    vi.mocked(fetchCheckoutProduct).mockResolvedValue(product({ price_usd: "39.00" }, { railProvider: null }) as never);
    const tree = await render("p1");
    const modes: string[] = [];
    walk(tree as unknown as Node, (el) => {
      if (typeof el.props["data-checkout-mode"] === "string") modes.push(el.props["data-checkout-mode"]);
    });
    expect(modes).toContain("no_rail");
    expect(modes).not.toContain("unpriced");
    expect(Sentry.captureException).not.toHaveBeenCalled();
  });

  it("live product with a set price keeps the BuyerEmailStep form (control)", async () => {
    vi.mocked(fetchCheckoutProduct).mockResolvedValue(product({ price_usd: "39.00" }) as never);
    const tree = await render("p1");
    let emailSteps = 0;
    walk(tree as unknown as Node, (el) => {
      if (el.type === "BuyerEmailStep") emailSteps += 1;
    });
    expect(emailSteps).toBe(1);
  });
});

describe("checkout page: paddle overlay error log is gated to Paddle-overlay checkouts", () => {
  const OVERLAY_LOG = "[checkout] paddle overlay unavailable";
  const MISSING_PRICE_LOG = "[checkout] paddle rail has no paddle_price_id";
  let errorSpy: ReturnType<typeof vi.spyOn>;
  const overlayLogs = () => errorSpy.mock.calls.filter((args: unknown[]) => String(args[0]).startsWith(OVERLAY_LOG)).length;

  beforeEach(() => {
    errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    errorSpy.mockRestore();
  });

  it("a live product on a non-Paddle rail never logs the Paddle overlay error", async () => {
    vi.mocked(fetchCheckoutProduct).mockResolvedValue(product({ paddle_price_id: "pri_1" }, { railProvider: "creem" }) as never);
    await render("p1");
    expect(overlayLogs()).toBe(0);
  });

  it("a Paddle rail with no paddle_price_id never logs the Paddle overlay error and logs the missing price once", async () => {
    vi.mocked(fetchCheckoutProduct).mockResolvedValue(product({ paddle_price_id: null }, { railProvider: "paddle" }) as never);
    await render("p1");
    expect(overlayLogs()).toBe(0);
    const missingPriceLogs = errorSpy.mock.calls.filter((args: unknown[]) => String(args[0]).startsWith(MISSING_PRICE_LOG));
    expect(missingPriceLogs).toHaveLength(1);
  });

  it("a live Paddle checkout with a usable overlay config logs no overlay error", async () => {
    const o = GLOBAL.payments.paddle.overlay;
    vi.stubEnv(o.client_token_env, "live_tok_123");
    vi.stubEnv(o.environment_env, "production");
    vi.mocked(fetchCheckoutProduct).mockResolvedValue(product({ paddle_price_id: "pri_1" }, { railProvider: "paddle" }) as never);
    await render("p1");
    expect(paddleOverlayConfig().ok).toBe(true);
    expect(overlayLogs()).toBe(0);
  });

  it("a live Paddle checkout with no overlay token logs the overlay error exactly once", async () => {
    const o = GLOBAL.payments.paddle.overlay;
    vi.stubEnv(o.client_token_env, "");
    vi.stubEnv(o.environment_env, "production");
    vi.mocked(fetchCheckoutProduct).mockResolvedValue(product({ paddle_price_id: "pri_1" }, { railProvider: "paddle" }) as never);
    await render("p1");
    expect(paddleOverlayConfig().ok).toBe(false);
    expect(overlayLogs()).toBe(1);
  });
});

describe("checkout page: more than one active rail fails closed", () => {
  let warnSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(() => {
    warnSpy.mockRestore();
  });

  it("1 active rail: names the merchant of record and attempts the Paddle overlay (unchanged)", async () => {
    const o = GLOBAL.payments.paddle.overlay;
    vi.stubEnv(o.client_token_env, "live_tok_123");
    vi.stubEnv(o.environment_env, "production");
    vi.mocked(fetchCheckoutProduct).mockResolvedValue(
      product({ paddle_price_id: "pri_live_1" }, { railProvider: "paddle", activeRailCount: 1 }) as never,
    );
    const tree = await render("p1");
    const html = renderToStaticMarkup(tree);
    expect(html).toContain("Your order is processed by Paddle.com, which acts as Merchant of Record.");
    const steps: Array<Record<string, unknown>> = [];
    walk(tree as unknown as Node, (el) => {
      if (el.type === "BuyerEmailStep") steps.push(el.props);
    });
    expect(steps[0].paddleClient).toEqual({ token: "live_tok_123", environment: "production" });
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it("2 active rails: names no merchant of record, skips the overlay, and warns exactly once", async () => {
    const o = GLOBAL.payments.paddle.overlay;
    vi.stubEnv(o.client_token_env, "live_tok_123");
    vi.stubEnv(o.environment_env, "production");
    vi.mocked(fetchCheckoutProduct).mockResolvedValue(
      product({ paddle_price_id: "pri_live_1" }, { railProvider: "paddle", activeRailCount: 2 }) as never,
    );
    const tree = await render("p1");
    const html = renderToStaticMarkup(tree);
    expect(html).not.toContain("Merchant of Record");
    expect(html).not.toContain("Paddle.com");
    const steps: Array<Record<string, unknown>> = [];
    walk(tree as unknown as Node, (el) => {
      if (el.type === "BuyerEmailStep") steps.push(el.props);
    });
    expect(steps[0].paddleClient).toBeNull();
    const multiRailWarns = warnSpy.mock.calls.filter((args: unknown[]) =>
      String(args[0]).startsWith("[checkout] more than one active rail"),
    );
    expect(multiRailWarns).toHaveLength(1);
  });
});

describe("checkout page: unknown product", () => {
  it("does not render a checkout when the product is not found", async () => {
    vi.mocked(fetchCheckoutProduct).mockResolvedValue(null as never);
    await expect(render("missing")).rejects.toThrow(/NEXT_NOT_FOUND/);
  });
});

describe("checkout page: Paddle Option A client config, MoR provider line, and house/creator sentence", () => {
  it("passes paddleClient when token, environment, paddle_price_id, and paddle rail match", async () => {
    const o = GLOBAL.payments.paddle.overlay;
    vi.stubEnv(o.client_token_env, "live_tok_123");
    vi.stubEnv(o.environment_env, "production");
    vi.mocked(fetchCheckoutProduct).mockResolvedValue(product({ paddle_price_id: "pri_live_1" }) as never);
    const tree = await render("p1");
    const steps: Array<Record<string, unknown>> = [];
    walk(tree as unknown as Node, (el) => {
      if (el.type === "BuyerEmailStep") steps.push(el.props);
    });
    expect(steps[0].paddleClient).toEqual({ token: "live_tok_123", environment: "production" });
  });

  it("logs an environment mismatch and sets paddleClient to null when the overlay is sandbox but the product is live", async () => {
    const o = GLOBAL.payments.paddle.overlay;
    vi.stubEnv(o.client_token_env, "sandbox_tok_123");
    vi.stubEnv(o.environment_env, "sandbox");
    vi.mocked(fetchCheckoutProduct).mockResolvedValue(product({ paddle_price_id: "pri_live_1" }) as never);
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const tree = await render("p1");
      const steps: Array<Record<string, unknown>> = [];
      walk(tree as unknown as Node, (el) => {
        if (el.type === "BuyerEmailStep") steps.push(el.props);
      });
      expect(steps[0].paddleClient).toBeNull();
      const mismatchLogs = errorSpy.mock.calls.filter((args) => String(args[0]).includes("does not match checkout mode"));
      expect(mismatchLogs).toHaveLength(1);
    } finally {
      errorSpy.mockRestore();
    }
  });

  it.each([
    ["an unpriced live Paddle product", product({ price_usd: null, paddle_price_id: "pri_live_1" }, { railProvider: "paddle" })],
    ["a Paddle rail with no paddle_price_id", product({ paddle_price_id: null }, { railProvider: "paddle" })],
    ["a Creem rail", product({ paddle_price_id: "pri_live_1" }, { railProvider: "creem" })],
  ])("never logs the overlay environment mismatch for %s", async (_label, fixture) => {
    const o = GLOBAL.payments.paddle.overlay;
    vi.stubEnv(o.client_token_env, "sandbox_tok_123");
    vi.stubEnv(o.environment_env, "sandbox");
    vi.mocked(fetchCheckoutProduct).mockResolvedValue(fixture as never);
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await render("p1");
      const mismatchLogs = errorSpy.mock.calls.filter((args) => String(args[0]).includes("does not match checkout mode"));
      expect(mismatchLogs).toHaveLength(0);
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("sets paddleClient to null when rail is non-paddle or paddle_price_id is missing", async () => {
    const o = GLOBAL.payments.paddle.overlay;
    vi.stubEnv(o.client_token_env, "live_tok_123");
    vi.stubEnv(o.environment_env, "production");

    vi.mocked(fetchCheckoutProduct).mockResolvedValue(product({ paddle_price_id: "pri_1" }, { railProvider: "creem" }) as never);
    let steps: Array<Record<string, unknown>> = [];
    walk((await render("p1")) as unknown as Node, (el) => {
      if (el.type === "BuyerEmailStep") steps.push(el.props);
    });
    expect(steps[0].paddleClient).toBeNull();

    vi.mocked(fetchCheckoutProduct).mockResolvedValue(product({ paddle_price_id: null }, { railProvider: "paddle" }) as never);
    steps = [];
    walk((await render("p1")) as unknown as Node, (el) => {
      if (el.type === "BuyerEmailStep") steps.push(el.props);
    });
    expect(steps[0].paddleClient).toBeNull();
  });

  it("names only the rail provider on the Merchant of Record line (never 'and others as enabled')", async () => {
    vi.mocked(fetchCheckoutProduct).mockResolvedValue(product({}, { railProvider: "paddle" }) as never);
    const paddleHtml = renderToStaticMarkup(await render("p1"));
    expect(paddleHtml).toContain("Your order is processed by Paddle.com, which acts as Merchant of Record.");
    expect(paddleHtml).not.toContain("and others as enabled");

    vi.mocked(fetchCheckoutProduct).mockResolvedValue(product({}, { railProvider: "creem" }) as never);
    const creemHtml = renderToStaticMarkup(await render("p1"));
    expect(creemHtml).toContain("Your order is processed by Creem, which acts as Merchant of Record.");
    expect(creemHtml).not.toContain("Paddle.com");
  });

  it("names ExpanPress as the seller and Whop only as the payment processor (Whop Seller Terms)", async () => {
    vi.mocked(fetchCheckoutProduct).mockResolvedValue(product({}, { railProvider: "whop" }) as never);
    const html = renderToStaticMarkup(await render("p1"));
    expect(html).toContain("Sold by ExpanPress. Whop processes your payment. Any sales tax or VAT added to your order is shown before you pay.");
    expect(html).not.toContain("Merchant of Record");
  });

  const AGAIN = "On the payment page, please type this same address again: your e-book is sent to the address you give there.";
  async function stepFor(railProvider: string, fields: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    vi.mocked(fetchCheckoutProduct).mockResolvedValue(product(fields, { railProvider }) as never);
    const steps: Array<Record<string, unknown>> = [];
    walk((await render("p1")) as unknown as Node, (el) => {
      if (el.type === "BuyerEmailStep") steps.push(el.props);
    });
    return steps[0];
  }
  const deliveryTextFor = async (railProvider: string): Promise<string> => String((await stepFor(railProvider)).deliveryText);

  // Signed in to Whop, the buyer pays with that account's address, so Whop has a note of its own.
  const WHOP = "Your e-book is sent to the address on the payment page: please make sure that it is this one, above all if you are signed in to Whop.";
  it.each([["whop", WHOP], ["creem", AGAIN], ["paddle", "we will send it by hand."]])("%s: the delivery text ends with what the buyer must know about the address there", async (rail, end) => {
    const text = await deliveryTextFor(rail);
    expect(text).toMatch(/^ExpanPress will email your e-book to this address, usually within 2 minutes\./);
    expect(text.endsWith(end)).toBe(true);
  });

  it("Paddle's overlay takes the typed address over, so nothing is asked again", async () => {
    const o = GLOBAL.payments.paddle.overlay;
    vi.stubEnv(o.client_token_env, "live_tok_123");
    vi.stubEnv(o.environment_env, "production");
    const step = await stepFor("paddle", { paddle_price_id: "pri_live_1" });
    expect(step.paddleClient).not.toBeNull();
    expect(String(step.deliveryText).endsWith("we will send it by hand.")).toBe(true);
  });

  it("asks again when the provider is unknown or not decided yet", () => {
    expect(emailAgainLine(null)).toBe(AGAIN);
    expect(emailAgainLine("unknown")).toBe(AGAIN);
  });

  it("states the format, how long the link works and the refund window before the buyer pays", async () => {
    vi.mocked(fetchCheckoutProduct).mockResolvedValue(product({ release_path: "release/book.pdf" }, { railProvider: "whop" }) as never);
    expect(renderToStaticMarkup(await render("p1"))).toContain(
      "PDF e-book. A download link is emailed after purchase and works for 7 days, so save your copy. Full refund within 14 days, for any reason, subject to Whop&#x27;s payment rules.",
    );
  });

  it.each([
    ["release/book.epub", "EPUB e-book"],
    ["release/book.MP3", "MP3 audiobook"],
    ["release/set.zip", "Bundle (ZIP file)"],
    ["release/book.xyz", "Digital download"],
    [null, "Digital download"],
  ])("names the format of the file the buyer receives (%s)", async (release_path, label) => {
    vi.mocked(fetchCheckoutProduct).mockResolvedValue(product({ release_path }, { railProvider: "whop" }) as never);
    const html = renderToStaticMarkup(await render("p1"));
    expect(html).toContain(`${label}. A download link is emailed after purchase`);
    if (release_path) expect(html).not.toContain(release_path);
  });

  it("offers the refund but leaves the final say to a provider that is Merchant of Record", async () => {
    vi.mocked(fetchCheckoutProduct).mockResolvedValue(product({}, { railProvider: "paddle" }) as never);
    const html = renderToStaticMarkup(await render("p1"));
    expect(html).toContain("Full refund within 14 days, for any reason, subject to Paddle.com&#x27;s buyer terms. Paddle.com has the final say as Merchant of Record.");
  });

  it("keeps the refund promise conditional when several rails are usable and the seller is not known yet", async () => {
    vi.mocked(fetchCheckoutProduct).mockResolvedValue(product({ paddle_price_id: null }, { railProvider: "paddle", activeRailCount: 2 }) as never);
    expect(renderToStaticMarkup(await render("p1"))).toContain("Full refund within 14 days, for any reason, subject to the payment provider&#x27;s rules.");
  });

  it("with no active rail the page names no merchant of record and no default provider", async () => {
    vi.mocked(fetchCheckoutProduct).mockResolvedValue(product({}, { railProvider: null }) as never);
    const html = renderToStaticMarkup(await render("p1"));
    expect(html).not.toContain("Merchant of Record");
    expect(html).not.toContain("Paddle.com");
    expect(html).not.toContain("Creem");
  });

  it("renders 'Published by ExpanPress' for house products and 'A creator-collaboration publication with <creator>' without middle dot", async () => {
    const stripTags = (html: string) => html.replace(/<[^>]+>/g, "");
    vi.mocked(fetchCheckoutProduct).mockResolvedValue(product({}, { displayName: GLOBAL.storefront.brand_name, isHouse: true }) as never);
    const houseHtml = renderToStaticMarkup(await render("p1"));
    expect(stripTags(houseHtml)).toContain("Published by ExpanPress");
    expect(houseHtml).not.toContain("creator-collaboration");

    vi.mocked(fetchCheckoutProduct).mockResolvedValue(product({}, { displayName: "Ada" }) as never);
    const creatorHtml = renderToStaticMarkup(await render("p1"));
    expect(stripTags(creatorHtml)).toContain("A creator-collaboration publication with Ada");
    expect(stripTags(creatorHtml)).not.toContain("publication · with");
  });
});
