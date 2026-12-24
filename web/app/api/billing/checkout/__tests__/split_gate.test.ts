// Split gate at the checkout route: a sale whose creator split cannot be resolved is refused before the buyer can pay, because
// the webhook could never book it (process_billing_webhook.ts throws on every retry). House and creator products alike.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { launchedLiveSwitch } from "./support/live_switch";
import { ownerTermsWorld, termsWorld, withTermsRow, type TermsWorld } from "./support/terms_row";
import { testRouting } from "./support/test_routing";
import { GET, HEAD, POST } from "../route";
import { refuseUnresolvedSplit } from "../split-gate";
import { GLOBAL } from "../../../../../../payments/src/settings_registry";

const state = vi.hoisted(() => ({ client: null as unknown, provider: "whop" }));
vi.mock("../../../../../../payments/src/supabase_admin", () => ({ getSupabaseAdmin: vi.fn(async () => state.client) }));
vi.mock("../../../../../../src/infrastructure/matrix_router/matrix_router", () => ({
  MatrixRouter: { getNextProvider: vi.fn(async () => state.provider) },
}));
vi.mock("../../../../../../payments/config/routing.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../../../../payments/config/routing.ts")>();
  const { testRoutingConfig } = await import("./support/test_routing");
  return testRoutingConfig(actual);
});
vi.mock("../../../../../../payments/src/settings_registry", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../../../../payments/src/settings_registry")>();
  const { providerInMode } = await import("./support/provider_in_mode");
  return {
    ...actual,
    isEnabledPaymentProvider: (name: string) => name === state.provider,
    paymentProviderSetting: (name: string) => providerInMode(name, actual.paymentProviderSetting(name), "live"),
  };
});
const spies = vi.hoisted(() => ({ whop: vi.fn(), sentry: vi.fn(), fault: vi.fn() }));
vi.mock("../../../../../../src/adapters/payments/whop_checkout", () => ({ createWhopConsentCheckout: spies.whop }));
vi.mock("@sentry/nextjs", () => ({ captureException: spies.sentry }));
vi.mock("../../../../../../payments/src/fault_reporter", () => ({ reportPaymentFault: spies.fault }));

const PID = "57596c19-c550-4bde-b17a-e87b86d005c5";
const SHA = "a".repeat(64);
const API = "http://localhost:3000/api/billing/checkout";
const RAIL: Record<string, string> = { whop: "https://whop.com/checkout/plan_live", paddle: "https://buy.paddle.com/live-rail" };
const MISSING = { terms: { data: null, error: null } };

const product = (house: boolean) => ({
  id: PID,
  store_product_id: "store_book_1",
  creator_id: "c0a80101-0000-4000-8000-000000000001",
  release_sha256: SHA,
  price_usd: "39.00",
  checkout_mode: "live",
  paddle_price_id: "pri_live_99",
  creators: { handle: "ada", is_house: house },
});
const CONSENTS = ["C1_data_accuracy", "C2_release_approval", "C3_revenue_split"].map((kind) => ({
  id: kind, kind, decision: "given", product_id: PID, supersedes: null, document_sha256: SHA,
}));

function install(world: TermsWorld, row: Record<string, unknown> = product(false), consents = CONSENTS): TermsWorld {
  const tables: Record<string, unknown> = {
    products: { select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: row, error: null }) }) }) },
    consents: { select: () => ({ eq: () => ({ in: async () => ({ data: consents, error: null, count: consents.length }) }) }) },
    house_release_pins: { select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: { sha256: SHA }, error: null }) }) }) },
    product_rails: {
      select: () => ({
        eq: () => ({ order: async () => ({ data: [{ provider: state.provider, weight: 100, checkout_url: RAIL[state.provider], active: true }], error: null }) }),
      }),
    },
  };
  state.client = withTermsRow({ from: (table: string) => tables[table] }, world);
  return world;
}

function route(provider: "whop" | "paddle"): void {
  state.provider = provider;
  testRouting.provider = provider;
}

const get = (accept = "application/json", query = "") => new NextRequest(`${API}?product=${PID}${query}`, { headers: { accept } });
function post(accept: string, consent = false): NextRequest {
  return new NextRequest(API, {
    method: "POST",
    headers: { accept, "content-type": "application/json" },
    body: JSON.stringify({ product: PID, buyer_email: "b@example.com", buyer_email_confirm: "b@example.com", buyer_consent: consent }),
  });
}

async function expectSplitUnresolved(res: Response): Promise<void> {
  expect(res.status).toBe(503);
  expect(res.headers.get("location")).toBeNull();
  expect(res.headers.get("cache-control")).toBe("no-store");
  expect(res.headers.get("retry-after")).toBe(String(GLOBAL.payments.checkout_no_rail_retry_after_seconds));
  const body = (await res.json()) as { ok: boolean; code: string; error: string };
  expect(body).toMatchObject({ ok: false, code: "split_unresolved" });
  expect(body.error).toMatch(/nothing was charged/i);
  expect(spies.whop).not.toHaveBeenCalled();
  expect(spies.fault).toHaveBeenCalledTimes(1);
  expect(spies.fault).toHaveBeenCalledWith(
    expect.any(Error),
    expect.objectContaining({ area: "billing.checkout", level: "error", tags: { path: "split_unresolved" } }),
  );
}

describe("checkout split gate", () => {
  launchedLiveSwitch();
  beforeEach(() => {
    route("whop");
    testRouting.kycPassed = true;
    for (const spy of Object.values(spies)) spy.mockReset();
    spies.whop.mockResolvedValue({ ok: true, url: "https://whop.com/checkout/ch_1", planId: "plan_live" });
    const o = GLOBAL.payments.paddle.overlay;
    vi.stubEnv(o.client_token_env, "live_tok_test");
    vi.stubEnv(o.environment_env, "production");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    testRouting.provider = null;
    testRouting.kycPassed = null;
  });

  it.each([["creator", false], ["house", true]])("a %s product with no terms row is refused on GET", async (_name, house) => {
    install(termsWorld(MISSING), product(house));
    await expectSplitUnresolved(await GET(get()));
  });

  it("a missing split is refused on POST with consent, before the Whop API is called", async () => {
    install(termsWorld(MISSING));
    await expectSplitUnresolved(await POST(post("application/json", true)));
  });

  it("a missing split is refused before the Paddle overlay payload", async () => {
    route("paddle");
    install(termsWorld(MISSING));
    await expectSplitUnresolved(await POST(post("application/json")));
  });

  it("HEAD answers the refusal GET would", async () => {
    install(termsWorld(MISSING));
    expect((await HEAD(get())).status).toBe(503);
  });

  it.each([
    ["no store_product_id", { store_product_id: null }],
    ["a blank store_product_id", { store_product_id: " " }],
    ["no creator handle", { creators: { handle: null, is_house: false } }],
  ])("a product with %s has no resolvable split", async (_name, patch) => {
    const world = install(termsWorld(), { ...product(false), ...patch });
    await expectSplitUnresolved(await GET(get()));
    expect(world.filters).toEqual([]);
  });

  it("a browser post gets the branded page", async () => {
    install(termsWorld(MISSING));
    const res = await POST(post("text/html"));
    expect(res.status).toBe(503);
    expect(res.headers.get("content-type")).toContain("text/html");
    const html = await res.text();
    expect(html).toContain("nothing was charged");
    expect(html).toContain("split_unresolved");
  });

  it.each([["creator", false], ["house", true]])("a %s product with a split passes on GET, asked by the webhook's keys, now, under the read deadline", async (_name, house) => {
    const world = install(ownerTermsWorld(house), product(house));
    const before = Date.now();
    const res = await GET(get());
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toContain(RAIL.whop);
    expect(world.filters).toContainEqual(["creators", "handle", "ada"]);
    expect(world.filters).toContainEqual(["products", "store_product_id", "store_book_1"]);
    const at = Date.parse(world.filters.find(([, col]) => col === "effective_from")?.[2] ?? "");
    expect(at).toBeGreaterThanOrEqual(before);
    expect(at).toBeLessThanOrEqual(Date.now());
    expect(world.signals).toHaveLength(3);
    expect(spies.fault).not.toHaveBeenCalled();
  });

  it("a zero split is a split", async () => {
    install(termsWorld({ terms: { data: { creator_split_pct: "0.00" }, error: null } }), product(true));
    expect((await GET(get())).status).toBe(302);
  });

  // Every combination of mode, owner type and value (ADR 0100, private register). Only live products are checked.
  const owners = [false, true];
  const splits = [0, 0.01, 50, 100];
  const table = ["live", "sandbox", "gated", null].flatMap((mode) => owners.flatMap((house) => splits.map((pct) => ({ mode, house, pct }))));
  it.each(table)("mode $mode, house $house, split $pct", async ({ mode, house, pct }) => {
    install(termsWorld({ terms: { data: { creator_split_pct: pct.toFixed(2) }, error: null } }));
    const res = await refuseUnresolvedSplit({ ...product(house), checkout_mode: mode }, PID);
    if (mode !== "live" || house === (pct === 0)) {
      expect(res).toBeNull();
      expect(spies.fault).not.toHaveBeenCalled();
      return;
    }
    expect(res?.status).toBe(503);
    expect(res?.headers.get("cache-control")).toBe("no-store");
    expect(await res?.json()).toMatchObject({ ok: false, code: "split_owner_mismatch" });
    expect(spies.fault).toHaveBeenCalledExactlyOnceWith(
      expect.any(Error),
      expect.objectContaining({ area: "billing.checkout", level: "error", tags: { path: "split_owner_mismatch" } }),
    );
  });

  it.each([false, true])("a live split that contradicts the owner is refused before the Whop API is called (house: %s)", async (house) => {
    install(ownerTermsWorld(!house), product(house));
    const res = await POST(post("application/json", true));
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ code: "split_owner_mismatch" });
    expect(spies.whop).not.toHaveBeenCalled();
  });

  it("a present split passes for POST and for the overlay", async () => {
    install(termsWorld());
    expect((await POST(post("text/html"))).status).toBe(303);
    route("paddle");
    install(termsWorld());
    const res = await POST(post("application/json"));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, kind: "paddle_overlay" });
  });

  it.each(["creator", "product", "terms"] as const)("a failed %s read is transient, not a missing split", async (read) => {
    install(termsWorld({ [read]: { data: null, error: { message: "db down" } } }));
    const res = await POST(post("application/json", true));
    expect(res.status).toBe(503);
    expect(res.headers.get("retry-after")).toBe(String(GLOBAL.payments.checkout_db_retry_after_seconds));
    expect(await res.json()).toMatchObject({ code: "lookup_unavailable" });
    expect(spies.whop).not.toHaveBeenCalled();
    expect(spies.fault).not.toHaveBeenCalled();
    expect(spies.sentry).toHaveBeenCalledWith(expect.any(Error), { tags: { surface: "checkout_route", reason: "split_read_failed" } });
  });

  it("the earlier gates keep their codes when the split is missing too", async () => {
    const world = install(termsWorld(MISSING), product(false), []);
    expect((await GET(get())).status).toBe(403);
    install(world, { ...product(false), price_usd: null });
    expect(await (await GET(get())).json()).toMatchObject({ code: "product_unpriced" });
    install(world);
    expect(await (await GET(get("application/json", "&rail=paddle"))).json()).toMatchObject({ code: "rail_changed" });
    route("paddle");
    install(world);
    expect(await (await POST(post("text/html,application/xhtml+xml", true))).text()).toContain("consent_not_carried");
    expect(world.filters).toEqual([]);
  });
});
