import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

// The route's one database read (ADR-0079): publishable key only, one RPC, and anything but a well-formed verdict is refused.
const sentry = vi.hoisted(() => ({ captureException: vi.fn() }));
vi.mock("@sentry/nextjs", () => ({ captureException: sentry.captureException }));
const supabase = vi.hoisted(() => ({ createClient: vi.fn(), rpc: vi.fn() }));
vi.mock("@supabase/supabase-js", () => ({ createClient: supabase.createClient }));

const { GET } = await import("../route");
const { readCheckoutSnapshot } = await import("../checkout-snapshot");

const PID = "57596c19-c550-4bde-b17a-e87b86d005c5";
const request = () => new NextRequest(`http://localhost:3000/api/billing/checkout?product=${PID}`);
const ok = (over: Record<string, unknown> = {}) => ({
  status: "ok",
  product: { id: PID, store_product_id: null, checkout_mode: "live", paddle_price_id: null, price_usd: 39, creators: { handle: "ada", is_house: false } },
  gate: { kind: "creator", allowed: true, reason: null },
  rails: [{ provider: "whop", weight: 100, checkout_url: "https://whop.com/checkout/plan_1", active: true }],
  ...over,
});
const reasons = () => sentry.captureException.mock.calls.map((c) => (c[1] as { tags: { reason: string } }).tags.reason);

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  sentry.captureException.mockReset();
  supabase.rpc.mockReset();
  supabase.createClient.mockReset().mockReturnValue({ rpc: supabase.rpc });
  vi.stubEnv("SUPABASE_URL", "https://unitchk.supabase.co");
  vi.stubEnv("SUPABASE_PUBLISHABLE_KEY", "publishable-test");
  vi.stubEnv("SUPABASE_SECRET_KEY", "secret-test");
  vi.stubEnv("PAYMENTS_LIVE_BOOKING_ENABLED", "true");
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("checkout snapshot read", () => {
  it("asks once, with the publishable key and never the secret key", async () => {
    supabase.rpc.mockResolvedValue({ data: ok(), error: null });
    const read = await readCheckoutSnapshot(PID);
    expect(read).toMatchObject({ product: { id: PID }, gate: { allowed: true } });
    expect(supabase.createClient).toHaveBeenCalledTimes(1);
    expect(supabase.createClient.mock.calls[0].slice(0, 2)).toEqual(["https://unitchk.supabase.co", "publishable-test"]);
    expect(JSON.stringify(supabase.createClient.mock.calls)).not.toContain("secret-test");
    expect(supabase.rpc.mock.calls).toEqual([["checkout_snapshot", { p_product: PID }]]);
  });

  it.each(["SUPABASE_URL", "SUPABASE_PUBLISHABLE_KEY"])("answers 500 and reports it when %s is unset, even with a secret key present", async (name) => {
    vi.stubEnv(name, "");
    const res = await GET(request());
    expect(res.status).toBe(500);
    expect(await res.json()).toMatchObject({ error: "Checkout consent verification failed" });
    expect(reasons()).toEqual(["checkout_db_unavailable"]);
    expect(supabase.createClient).not.toHaveBeenCalled();
  });

  it("answers 503 with Retry-After when the function fails or is missing from the database", async () => {
    supabase.rpc.mockResolvedValue({ data: null, error: { code: "PGRST202", message: "Could not find the function public.checkout_snapshot" } });
    const res = await GET(request());
    expect(res.status).toBe(503);
    expect(res.headers.get("retry-after")).toBeTruthy();
    expect(reasons()).toEqual(["snapshot_read_failed"]);
  });

  // The route judges mode and price itself first, so these come up only when the database is stricter than the route.
  it.each([
    ["not_launched", 403, "Checkout forbidden: product is not launched"],
    ["product_unpriced", 409, "Product has no price and is not available for purchase"],
    ["consents_not_active", 403, "Checkout forbidden: required creator consents are not active"],
    ["release_hash_mismatch", 403, "Checkout forbidden: release hash mismatch"],
  ])("answers the database's %s refusal with %i", async (reason, status, error) => {
    supabase.rpc.mockResolvedValue({ data: ok({ gate: { kind: "creator", allowed: false, reason }, rails: [] }), error: null });
    const res = await GET(request());
    expect(res.status).toBe(status);
    expect(await res.json()).toMatchObject({ error });
  });

  it.each([
    ["no answer", null],
    ["an unknown status", { status: "fine" }],
    ["no gate", ok({ gate: undefined })],
    ["a string verdict", ok({ gate: { kind: "creator", allowed: "true", reason: null } })],
    ["an allowed verdict that carries a refusal reason", ok({ gate: { kind: "creator", allowed: true, reason: "consents_not_active" } })],
    ["an unknown refusal reason", ok({ gate: { kind: "creator", allowed: false, reason: "other" } })],
    ["rails that are not a list", ok({ rails: {} })],
  ])("fails closed with 500 on %s", async (_name, data) => {
    supabase.rpc.mockResolvedValue({ data, error: null });
    const res = await GET(request());
    expect(res.status).toBe(500);
    expect(res.headers.get("location")).toBeNull();
    expect(reasons()).toEqual(["checkout_gate_unexpected"]);
  });
});
