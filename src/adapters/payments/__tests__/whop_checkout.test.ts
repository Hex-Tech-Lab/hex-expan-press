// whop_checkout.ts: the Whop checkout configuration that carries the buyer's consent (F-1 on PR #171). No network: the Whop calls
// are injected, and the fault reporter is spied on so each refusal is seen.
import { beforeEach, describe, expect, it, vi } from "vitest";

const reportFaultMock = vi.hoisted(() => vi.fn());
vi.mock("../../../../payments/src/fault_reporter.ts", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../../../payments/src/fault_reporter.ts")>();
  return { ...real, reportPaymentFault: reportFaultMock };
});

const { GLOBAL } = await import("../../../../payments/src/settings_registry.ts");
const { createWhopConsentCheckout, isWhopPurchaseUrl, sdkWhopCheckoutApi, whopPlanIdFromUrl, whopRailRefFromUrl } = await import(
  "../whop_checkout.ts"
);
type Api = import("../whop_checkout.ts").WhopCheckoutApi;

const PID = "57596c19-c550-4bde-b17a-e87b86d005c5";
const KEY = GLOBAL.delivery.buyer_consent_metadata_key;
const BUDGET = GLOBAL.payments.whop_checkout_timeout_ms;
// A frozen clock: with Date.now a millisecond can pass between the deadline and the call, so the budget would not be exact.
const FROZEN = () => 1_000;

function api(
  overrides: Partial<Api> = {},
): Api & { create: ReturnType<typeof vi.fn>; retrieve: ReturnType<typeof vi.fn>; plan: ReturnType<typeof vi.fn> } {
  return {
    create: vi.fn(async () => ({ purchase_url: "https://whop.com/checkout/ch_new1" })),
    retrieve: vi.fn(async () => ({ variant: { id: "plan_abc" }, account_id: "biz_1", redirect_url: "https://expanpress.com/books/duane/thanks" })),
    plan: vi.fn(async () => ({ account: { id: "biz_1" } })),
    ...overrides,
  } as never;
}

const refusals = () => reportFaultMock.mock.calls.filter(([, ctx]) => ctx?.tags?.path === "consent_checkout_refused");

beforeEach(() => reportFaultMock.mockClear());

describe("whopRailRefFromUrl / whopPlanIdFromUrl", () => {
  it("reads a plan or a checkout configuration from the last path segment, and nothing else", () => {
    expect(whopRailRefFromUrl("https://whop.com/checkout/plan_abc123")).toEqual({ kind: "plan", id: "plan_abc123" });
    expect(whopRailRefFromUrl("https://whop.com/checkout/ch_XYZ9/")).toEqual({ kind: "configuration", id: "ch_XYZ9" });
    expect(whopRailRefFromUrl("https://whop.com/checkout/prod_live")).toBeNull();
    expect(whopRailRefFromUrl("not a url")).toBeNull();
    expect(whopPlanIdFromUrl("https://whop.com/checkout/plan_abc123")).toBe("plan_abc123");
    expect(whopPlanIdFromUrl("https://whop.com/checkout/ch_XYZ9")).toBeNull();
  });
});

describe("the metadata of the checkout", () => {
  it.each([
    [{ consent: true, source: "creator_bio" }, { [KEY]: "true", reference_id: "creator_bio", product_id: PID }],
    [{ consent: true }, { [KEY]: "true", product_id: PID }],
    [{ source: "creator_bio" }, { reference_id: "creator_bio", product_id: PID }],
  ])("%j", async (given, metadata) => {
    const whop = api();
    await createWhopConsentCheckout({ railUrl: "https://whop.com/checkout/plan_abc", productId: PID, ...given }, whop, FROZEN);
    expect(whop.create.mock.calls[0][0].metadata).toEqual(metadata);
  });
});

describe("the report when Whop makes no checkout", () => {
  it.each([
    [{ consent: true, source: "ig" }, "consent_checkout_refused", "error"],
    [{ source: "ig" }, "source_checkout_refused", "warning"],
  ])("%j", async (given, path, level) => {
    const down = api({ create: vi.fn(async () => Promise.reject(new Error("down"))) as never });
    const out = await createWhopConsentCheckout({ railUrl: "https://whop.com/checkout/plan_abc", productId: PID, ...given }, down, FROZEN);
    expect(out.ok).toBe(false);
    expect(reportFaultMock.mock.calls.map(([, c]) => [c.tags.path, c.level])).toEqual([[path, level]]);
  });
});

describe("isWhopPurchaseUrl", () => {
  it("accepts https on whop.com or a subdomain only", () => {
    expect(isWhopPurchaseUrl("https://whop.com/checkout/ch_1")).toBe(true);
    expect(isWhopPurchaseUrl("https://sandbox.whop.com/checkout/ch_1")).toBe(true);
    expect(isWhopPurchaseUrl("http://whop.com/checkout/ch_1")).toBe(false);
    expect(isWhopPurchaseUrl("https://evilwhop.com/checkout/ch_1")).toBe(false);
    expect(isWhopPurchaseUrl("https://whop.com.evil.io/x")).toBe(false);
    expect(isWhopPurchaseUrl("https://user:pw@whop.com/x")).toBe(false);
    expect(isWhopPurchaseUrl("")).toBe(false);
    expect(isWhopPurchaseUrl(null)).toBe(false);
  });
});

describe("createWhopConsentCheckout", () => {
  it("creates a configuration on the plan with the consent and the product id as metadata", async () => {
    const whop = api();
    const out = await createWhopConsentCheckout({ railUrl: "https://whop.com/checkout/plan_abc", consent: true, productId: PID }, whop, FROZEN);
    expect(out).toEqual({ ok: true, url: "https://whop.com/checkout/ch_new1", planId: "plan_abc" });
    expect(whop.retrieve).not.toHaveBeenCalled();
    // Whop requires account_id, so a plan link reads the plan's account first (cubic P1, PR 171).
    expect(whop.plan).toHaveBeenCalledWith("plan_abc", BUDGET);
    expect(whop.create).toHaveBeenCalledWith({ variant_id: "plan_abc", account_id: "biz_1", metadata: { [KEY]: "true", product_id: PID } }, BUDGET);
    expect(refusals()).toHaveLength(0);
  });

  it("reads a ch_ rail back from Whop and keeps its plan, account and https redirect", async () => {
    const whop = api();
    const out = await createWhopConsentCheckout({ railUrl: "https://whop.com/checkout/ch_rail1", consent: true, productId: PID }, whop, FROZEN);
    expect(out).toMatchObject({ ok: true, planId: "plan_abc" });
    expect(whop.retrieve).toHaveBeenCalledWith("ch_rail1", BUDGET);
    expect(whop.create).toHaveBeenCalledWith(
      { variant_id: "plan_abc", account_id: "biz_1", redirect_url: "https://expanpress.com/books/duane/thanks", metadata: { [KEY]: "true", product_id: PID } },
      BUDGET,
    );
  });

  // A sandbox buyer must not be returned to the live site, which has no record of the sale (PR 187).
  it.each([
    ["a live redirect", "https://expanpress.com/books/duane/thanks", undefined],
    ["its own redirect", "https://hex-pay-sandbox.vercel.app/books/duane/thanks", "https://hex-pay-sandbox.vercel.app/books/duane/thanks"],
  ])("on the sandbox database, %s is copied only when it is this deployment's own", async (_name, redirect_url, want) => {
    vi.stubEnv("PAYMENTS_SANDBOX_DATABASE_REF", "testref");
    vi.stubEnv("SUPABASE_URL", "https://testref.supabase.co");
    vi.stubEnv("DELIVERY_DOWNLOAD_ORIGIN", "https://hex-pay-sandbox.vercel.app");
    try {
      const whop = api({ retrieve: vi.fn(async () => ({ variant: { id: "plan_abc" }, account_id: "biz_1", redirect_url })) });
      await createWhopConsentCheckout({ railUrl: "https://whop.com/checkout/ch_rail1", consent: true, productId: PID }, whop);
      expect(whop.create).toHaveBeenCalledOnce();
      expect((whop.create.mock.calls[0]?.[0] as { redirect_url?: string }).redirect_url).toBe(want);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each([
    ["a live redirect", "https://expanpress.com/books/duane/thanks", undefined],
    ["its own redirect", "https://hex-pay-sandbox.vercel.app/books/duane/thanks", "https://hex-pay-sandbox.vercel.app/books/duane/thanks"],
  ])("on the sandbox database, %s of a plan is copied only when it is this deployment's own", async (_name, redirect_url, want) => {
    vi.stubEnv("PAYMENTS_SANDBOX_DATABASE_REF", "testref");
    vi.stubEnv("SUPABASE_URL", "https://testref.supabase.co");
    vi.stubEnv("DELIVERY_DOWNLOAD_ORIGIN", "https://hex-pay-sandbox.vercel.app");
    try {
      const whop = api({ plan: vi.fn(async () => ({ account: { id: "biz_1" }, redirect_url })) });
      await createWhopConsentCheckout({ railUrl: "https://whop.com/checkout/plan_rail1", consent: true, productId: PID }, whop);
      expect(whop.create).toHaveBeenCalledOnce();
      expect((whop.create.mock.calls[0]?.[0] as { redirect_url?: string }).redirect_url).toBe(want);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each([
    ["https://expanpress.com/books/house/thanks", "https://expanpress.com/books/house/thanks"],
    ["http://example.com", undefined],
    ["https://", undefined],
    [null, undefined],
    [undefined, undefined],
  ])("keeps where a plan sends the buyer after paying: %s", async (redirect_url, want) => {
    const whop = api({ plan: vi.fn(async () => ({ account: { id: "biz_1" }, redirect_url })) });
    await createWhopConsentCheckout({ railUrl: "https://whop.com/checkout/plan_abc", productId: PID, consent: true }, whop, FROZEN);
    expect(whop.create).toHaveBeenCalledOnce();
    expect((whop.create.mock.calls[0]?.[0] as { redirect_url?: string }).redirect_url).toBe(want);
  });

  it.each([
    ["a plan without an address", "plan_abc", null, "https://expanpress.com/books/house/thanks"],
    ["a configuration without an address", "ch_abc", null, "https://expanpress.com/books/house/thanks"],
    ["a plan with an address that is not copied", "plan_abc", "http://example.com", "https://expanpress.com/books/house/thanks"],
    ["a plan with an address of the test site", "plan_abc", "https://hex-pay-sandbox.vercel.app/books/house/thanks", "https://expanpress.com/books/house/thanks"],
    ["a configuration with an address of another site", "ch_abc", "https://example.com/thanks", "https://expanpress.com/books/house/thanks"],
    ["a plan with its own address", "plan_abc", "https://expanpress.com/books/duane/thanks", "https://expanpress.com/books/duane/thanks"],
  ])("sends our thank-you page for %s", async (_name, link, redirect_url, want) => {
    const whop = api({
      plan: vi.fn(async () => ({ account: { id: "biz_1" }, redirect_url })),
      retrieve: vi.fn(async () => ({ variant: { id: "plan_abc" }, account_id: "biz_1", redirect_url })),
    });
    const made = await createWhopConsentCheckout({ railUrl: `https://whop.com/checkout/${link}`, productId: PID, consent: true, returnUrl: "https://expanpress.com/books/house/thanks" }, whop, FROZEN);
    expect(made.ok).toBe(true);
    expect(whop.create).toHaveBeenCalledWith(expect.objectContaining({ redirect_url: want }), expect.anything());
  });

  it("does not copy a non-https redirect from the rail's configuration", async () => {
    const whop = api({ retrieve: vi.fn(async () => ({ variant: { id: "plan_abc" }, account_id: "biz_1", redirect_url: "http://example.com" })) });
    await createWhopConsentCheckout({ railUrl: "https://whop.com/checkout/ch_rail1", consent: true, productId: PID }, whop);
    expect(whop.create.mock.calls[0]?.[0]).toEqual({ variant_id: "plan_abc", account_id: "biz_1", metadata: { [KEY]: "true", product_id: PID } });
  });

  it("keeps the rail configuration's affiliate code, payment-method overrides and 3-D Secure level (cubic P2, PR 171)", async () => {
    const pmc = { enabled: ["card"], include_platform_defaults: false };
    const whop = api({
      retrieve: vi.fn(async () => ({
        variant: { id: "plan_abc" },
        account_id: "biz_1",
        redirect_url: null,
        affiliate_code: "aff1",
        payment_method_configuration: pmc,
        three_ds_level: "mandate_challenge",
      })),
    });
    await createWhopConsentCheckout({ railUrl: "https://whop.com/checkout/ch_rail1", consent: true, productId: PID }, whop, FROZEN);
    expect(whop.create.mock.calls[0]?.[0]).toEqual({
      variant_id: "plan_abc",
      account_id: "biz_1",
      metadata: { [KEY]: "true", product_id: PID },
      affiliate_code: "aff1",
      payment_method_configuration: pmc,
      three_ds_level: "mandate_challenge",
    });
  });

  it("shares one time budget between the read and the create, and refuses when the read used it all", async () => {
    let t = 1_000;
    const now = () => t;
    const slowRead = api({ retrieve: vi.fn(async () => { t += 400; return { variant: { id: "plan_abc" }, account_id: "biz_1" }; }) });
    await createWhopConsentCheckout({ railUrl: "https://whop.com/checkout/ch_rail1", consent: true, productId: PID }, slowRead, now);
    expect(slowRead.create.mock.calls[0]?.[1]).toBe(BUDGET - 400);

    t = 1_000;
    const spentRead = api({ retrieve: vi.fn(async () => { t += BUDGET; return { variant: { id: "plan_abc" }, account_id: "biz_1" }; }) });
    const out = await createWhopConsentCheckout({ railUrl: "https://whop.com/checkout/ch_rail1", consent: true, productId: PID }, spentRead, now);
    expect(out).toMatchObject({ ok: false });
    expect(spentRead.create).not.toHaveBeenCalled();
    expect(refusals()).toHaveLength(1);
  });

  it.each([
    ["a rail link that names no plan or configuration", "https://whop.com/checkout/prod_live", api()],
    ["a configuration with no plan", "https://whop.com/checkout/ch_rail1", api({ retrieve: vi.fn(async () => ({ variant: null })) })],
    ["a configuration with no account", "https://whop.com/checkout/ch_rail1", api({ retrieve: vi.fn(async () => ({ variant: { id: "plan_abc" }, account_id: null })) })],
    ["a plan with no account", "https://whop.com/checkout/plan_abc", api({ plan: vi.fn(async () => ({ account: null })) })],
    ["a plan read that throws", "https://whop.com/checkout/plan_abc", api({ plan: vi.fn(async () => { throw new Error("boom"); }) })],
    ["a purchase_url on another host", "https://whop.com/checkout/plan_abc", api({ create: vi.fn(async () => ({ purchase_url: "https://evil.example/pay" })) })],
    ["no purchase_url", "https://whop.com/checkout/plan_abc", api({ create: vi.fn(async () => ({})) })],
    ["a create that throws (timeout)", "https://whop.com/checkout/plan_abc", api({ create: vi.fn(async () => { throw Object.assign(new Error("secret detail"), { name: "TimeoutError" }); }) })],
    ["a read that throws", "https://whop.com/checkout/ch_rail1", api({ retrieve: vi.fn(async () => { throw new Error("boom"); }) })],
  ])("refuses, reports and never throws on %s", async (_label, railUrl, whop) => {
    const out = await createWhopConsentCheckout({ railUrl, consent: true, productId: PID }, whop);
    expect(out.ok).toBe(false);
    expect(refusals()).toHaveLength(1);
    const [err, ctx] = refusals()[0] ?? [];
    expect(ctx).toMatchObject({ area: "whop.checkout", level: "error" });
    // The SDK error message can echo request details, so only the error name is reported.
    expect((err as Error).message).not.toContain("secret detail");
  });
});

describe("sdkWhopCheckoutApi", () => {
  it("refuses when a registry value or the key is missing, and never falls back", () => {
    expect(sdkWhopCheckoutApi(undefined)).toMatchObject({ ok: false });
    const base = { api_key_env: "WHOP_SANDBOX_UNIT_KEY_UNSET_123", provider_mode: "sandbox", base_urls: { sandbox: "https://sandbox-api.whop.com/api/v1" } };
    expect(sdkWhopCheckoutApi(base as never)).toEqual({ ok: false, reason: "missing WHOP_SANDBOX_UNIT_KEY_UNSET_123" });
    vi.stubEnv("WHOP_SANDBOX_UNIT_KEY_UNSET_123", "unit-key");
    try {
      expect(sdkWhopCheckoutApi({ ...base, provider_mode: "other" } as never)).toMatchObject({ ok: false });
      // A sandbox key never calls the live API.
      expect(sdkWhopCheckoutApi({ ...base, provider_mode: "live", base_urls: { live: "https://api.whop.com/api/v1" } } as never)).toMatchObject({ ok: false, reason: expect.stringContaining("does not say live") });
      // A live key never calls the sandbox API.
      vi.stubEnv("WHOP_LIVE_UNIT_KEY", "unit-key");
      expect(sdkWhopCheckoutApi({ ...base, api_key_env: "WHOP_LIVE_UNIT_KEY" } as never)).toMatchObject({ ok: false, reason: expect.stringContaining("does not say sandbox") });
      // A key whose name says no mode is refused, although it has a value.
      vi.stubEnv("WHOP_UNIT_KEY", "unit-key");
      expect(sdkWhopCheckoutApi({ ...base, api_key_env: "WHOP_UNIT_KEY" } as never)).toMatchObject({ ok: false, reason: expect.stringContaining("does not say sandbox") });
      expect(sdkWhopCheckoutApi({ ...base, base_urls: {} } as never)).toMatchObject({ ok: false });
      expect(sdkWhopCheckoutApi(base as never)).toMatchObject({ ok: true });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("reads a plan at Whop's present address, not at the outdated one", async () => {
    const asked = vi.fn(async (_url: unknown) => Response.json({ id: "plan_abc", account: { id: "biz_1", title: "House" } }));
    vi.stubGlobal("fetch", asked);
    vi.stubEnv("WHOP_SANDBOX_UNIT_KEY", "unit-key");
    try {
      const built = sdkWhopCheckoutApi({ provider_mode: "sandbox", api_key_env: "WHOP_SANDBOX_UNIT_KEY", base_urls: { sandbox: "https://sandbox-api.whop.com/api/v1" } } as never);
      if (!built.ok) throw new Error(built.reason);
      await expect(built.api.plan("plan_abc", 1000)).resolves.toMatchObject({ account: { id: "biz_1" } });
      expect(asked).toHaveBeenCalledOnce();
      expect(String(asked.mock.calls[0]?.[0])).toBe("https://sandbox-api.whop.com/api/v1/variants/plan_abc");
    } finally {
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
    }
  });
});
