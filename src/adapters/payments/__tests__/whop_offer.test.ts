import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WhopError } from "@whop/sdk";
import { PAYMENT_PROVIDERS } from "../../../../payments/src/settings_registry.ts";
import type { WhopCheckoutApi, WhopPlanAccount } from "../whop_checkout.ts";
import { compareWhopOffer } from "../whop_offer.ts";

const BOOK = { storeProductId: "prod_Quiet1", priceUsd: 9, currency: "USD" };
const PLAN: WhopPlanAccount = { product: { id: "prod_Quiet1" }, initial_price: 9, currency: "usd", billing_type: "one_time", visibility: "hidden" };
const LINK = "https://whop.com/checkout/plan_1";

const api = { create: vi.fn<WhopCheckoutApi["create"]>(), retrieve: vi.fn<WhopCheckoutApi["retrieve"]>(), plan: vi.fn<WhopCheckoutApi["plan"]>() };
const compare = (link = LINK) => compareWhopOffer(link, BOOK, 1000, api);

beforeEach(() => {
  api.create.mockReset();
  api.retrieve.mockReset().mockResolvedValue({ variant: { id: "plan_1" } });
  api.plan.mockReset().mockResolvedValue(PLAN);
});

describe("what Whop sells behind a link, compared with the book", () => {
  it.each([LINK, "https://whop.com/checkout/ch_abc"])("is the same for %s, and nothing is created at Whop", async (link) => {
    await expect(compare(link)).resolves.toEqual({ kind: "same" });
    expect(api.plan).toHaveBeenCalledExactlyOnceWith("plan_1", 1000);
    expect(api.create).not.toHaveBeenCalled();
  });

  it.each<[string, Partial<WhopPlanAccount>, string]>([
    ["another product", { product: { id: "prod_Other" } }, "product is prod_Other, not prod_Quiet1"],
    ["no product", { product: null }, "product is none, not prod_Quiet1"],
    ["another price", { initial_price: 9.5 }, "price is 9.5, not 9"],
    ["a price of 0", { initial_price: 0 }, "price is 0, not 9"],
    ["another currency", { currency: "eur" }, "currency is EUR, not USD"],
    ["a subscription", { billing_type: "renewal" }, "kind of payment is renewal, not one_time"],
    ["an archived price", { visibility: "archived" }, "state is archived, not on sale"],
    ["two differences", { initial_price: 8, currency: "eur" }, "price is 8, not 9; currency is EUR, not USD"],
  ])("is different for %s", async (_case, change, reason) => {
    api.plan.mockResolvedValue({ ...PLAN, ...change });
    await expect(compare()).resolves.toEqual({ kind: "different", reason });
  });

  it("asks for the price that the configuration names", async () => {
    api.retrieve.mockResolvedValue({ variant: { id: "plan_Named7" } });
    await expect(compare("https://whop.com/checkout/ch_abc")).resolves.toEqual({ kind: "same" });
    expect(api.retrieve).toHaveBeenCalledExactlyOnceWith("ch_abc", 1000);
    expect(api.plan).toHaveBeenCalledExactlyOnceWith("plan_Named7", 1000);
  });

  it("is different for a link that names no price, without a question to Whop", async () => {
    await expect(compare("https://whop.com/expanpress/the-quiet-workshop")).resolves.toMatchObject({ kind: "different" });
    expect(api.plan).not.toHaveBeenCalled();
  });

  it.each(["https://evil.example/checkout/plan_1", "https://whop.com.evil.example/checkout/plan_1", "https://user:pw@whop.com/checkout/plan_1", "http://whop.com/checkout/plan_1"])("is different for %s, which is not Whop's page, without a question to Whop", async (link) => {
    await expect(compare(link)).resolves.toEqual({ kind: "different", reason: "the link is not a page of whop.com" });
    expect(api.plan).not.toHaveBeenCalled();
  });

  it("names a difference also when Whop leaves another value out", async () => {
    api.plan.mockResolvedValue({ initial_price: 8 });
    await expect(compare()).resolves.toEqual({ kind: "different", reason: "price is 8, not 9" });
  });

  it.each<[string, () => void, string]>([
    ["a value is not shown", () => api.plan.mockResolvedValue({ ...PLAN, product: undefined, currency: null }), "Whop does not show: product, currency"],
    ["the state is not shown", () => api.plan.mockResolvedValue({ ...PLAN, visibility: undefined }), "Whop does not show: whether the price is on sale"],
    ["the state is new to us", () => api.plan.mockResolvedValue({ ...PLAN, visibility: "paused" }), "Whop does not show: whether the price is on sale"],
    ["the answer is empty", () => api.plan.mockResolvedValue(null), "Whop gave an empty answer"],
    ["Whop refuses the question", () => api.plan.mockRejectedValue(new WhopError({ message: "key apik_secret", statusCode: 403 })), " 403"],
    ["there is no answer", () => api.plan.mockRejectedValue(new TypeError("fetch failed for apik_secret")), "Whop could not be asked: TypeError"],
  ])("is unknown, never the same, when %s", async (_case, arrange, reason) => {
    arrange();
    const found = await compare();
    expect(found).toMatchObject({ kind: "unknown", reason: expect.stringContaining(reason) });
    expect(JSON.stringify(found)).not.toContain("apik_secret");
  });

  it.each([null, { id: null }, { id: "../accounts/me" }, { id: 123 }])("is unknown when a configuration names no price: %j", async (variant) => {
    api.retrieve.mockResolvedValue({ variant } as never);
    await expect(compare("https://whop.com/checkout/ch_abc")).resolves.toEqual({ kind: "unknown", reason: "Whop does not say which price the link sells" });
    expect(api.plan).not.toHaveBeenCalled();
  });
});

describe("the settings decide whether Whop can be asked", () => {
  const registry = PAYMENT_PROVIDERS as unknown as Record<string, Record<string, unknown>>;
  const before = registry.whop;
  const asked = vi.fn<typeof fetch>();
  beforeEach(() => {
    asked.mockReset().mockImplementation(async () => Response.json(PLAN));
    vi.stubGlobal("fetch", asked);
  });
  afterEach(() => {
    registry.whop = before;
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("the sandbox is never asked about a live link", async () => {
    registry.whop = { ...before, provider_mode: "sandbox" };
    vi.stubEnv("WHOP_SANDBOX_API_KEY", "unit-test-placeholder");
    await expect(compareWhopOffer(LINK, BOOK, 1000)).resolves.toEqual({ kind: "unknown", reason: "the settings used here are not Whop's live ones" });
    expect(asked).not.toHaveBeenCalled();
  });

  it("without the live key it says which one is missing", async () => {
    registry.whop = { ...before, provider_mode: "live", api_key_env: "WHOP_LIVE_API_KEY" };
    vi.stubEnv("WHOP_LIVE_API_KEY", "");
    await expect(compareWhopOffer(LINK, BOOK, 1000)).resolves.toEqual({ kind: "unknown", reason: "missing WHOP_LIVE_API_KEY" });
    expect(asked).not.toHaveBeenCalled();
  });

  it("with the live key Whop's live address is asked for the price, by reading only", async () => {
    registry.whop = { ...before, provider_mode: "live", api_key_env: "WHOP_LIVE_API_KEY" };
    vi.stubEnv("WHOP_LIVE_API_KEY", "unit-test-placeholder");
    await expect(compareWhopOffer(LINK, BOOK, 1000)).resolves.toEqual({ kind: "same" });
    const [address, init] = asked.mock.calls[0]!;
    expect(String(address)).toBe("https://api.whop.com/api/v1/variants/plan_1");
    expect(init?.method).toBe("GET");
    expect(asked).toHaveBeenCalledTimes(1);
  });
});
