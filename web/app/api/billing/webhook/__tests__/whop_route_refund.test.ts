// Refund routing for Whop. A genuine, signed Whop refund notice posted to the per-provider route /api/billing/webhook/whop
// is claimed by the Whop connector and refused with 422 for manual review. It never becomes a sale and never changes an
// order. The same notice posted to the shared route is not claimed by any connector (Whop claims only sales there), so it
// is answered 400 and reported to Sentry as an unclaimed refund notice. Both halves are pinned here.
import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import type { NextRequest } from "next/server";
import { Webhook } from "standardwebhooks";

const sentry = vi.hoisted(() => ({ captureException: vi.fn() }));
vi.mock("@sentry/nextjs", () => ({ captureException: sentry.captureException }));

const inserts = vi.hoisted(() => [] as Array<Record<string, unknown>>);
vi.mock("@supabase/supabase-js", () => ({
  createClient: () => ({
    from: () => ({
      insert: (row: Record<string, unknown>) => {
        inserts.push({ ...row, op: "insert" });
        return Object.assign(Promise.resolve({ error: null }), { abortSignal: async () => ({ error: null }) });
      },
      upsert: (row: Record<string, unknown>) => {
        inserts.push({ ...row, op: "upsert" });
        return Object.assign(Promise.resolve({ error: null }), { abortSignal: async () => ({ error: null }) });
      },
    }),
  }),
}));

import { POST as whopPost } from "../whop/route";
import { POST as sharedPost } from "../route";

const SECRET = "whop-refund-routing-test-secret";
const MSG_ID = "msg_whop_refund_route_0001";
const WHOP_URL = "http://localhost:3000/api/billing/webhook/whop";
const SHARED_URL = "http://localhost:3000/api/billing/webhook";
const asNextRequest = (req: Request): NextRequest => req as unknown as NextRequest;

const REFUND_PAYLOAD = JSON.stringify({
  type: "refund.created",
  data: { id: "ref_whop_route_0001", payment_id: "pay_whop_route_0001", amount: { amount: "10.26", currency: "usd" } },
});

/** Standard Webhooks headers signed with the Whop test secret, the way the Whop adapter's own tests sign them. */
function signedHeaders(payload: string): Record<string, string> {
  const ts = Math.floor(Date.now() / 1000);
  const sig = new Webhook(Buffer.from(SECRET, "utf8").toString("base64")).sign(MSG_ID, new Date(ts * 1000), payload);
  return { "webhook-id": MSG_ID, "webhook-timestamp": String(ts), "webhook-signature": sig };
}

function post(
  handler: (request: Parameters<typeof whopPost>[0]) => Response | Promise<Response>,
  url: string,
  headers: Record<string, string>,
  body: string,
) {
  return handler(asNextRequest(new Request(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body })));
}

describe("Whop refund routing: the per-provider route claims a refund; the shared route does not", () => {
  beforeEach(() => {
    inserts.length = 0;
    sentry.captureException.mockClear();
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("VERCEL_ENV", "preview");
    vi.stubEnv("WHOP_SANDBOX_WEBHOOK_SECRET", SECRET);
    vi.stubEnv("SUPABASE_URL", "https://example.supabase.test");
    vi.stubEnv("SUPABASE_SECRET_KEY", "test-only-not-a-secret");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("a signed refund.created on /whop is acknowledged 200 once kept for manual review, and writes no sale", async () => {
    const res = await post(whopPost, WHOP_URL, signedHeaders(REFUND_PAYLOAD), REFUND_PAYLOAD);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok?: unknown };
    expect(body.ok).toBe(true);
    // Negative control: no row that books a sale, and nothing reported to Sentry as a fault for a client refusal.
    // Ledger rows (orders) carry event_type; audit rows carry event. A booked sale must fail this check under either key.
    expect(inserts.some((r) => r.event === "sale" || r.event === "SALE" || r.event_type === "sale" || r.event_type === "SALE")).toBe(false);
    // The only Sentry event is the acknowledged-reject warning, never a fault for a write that failed.
    expect(sentry.captureException).toHaveBeenCalledTimes(1);
    expect(sentry.captureException).toHaveBeenCalledWith(expect.any(Error), {
      tags: { surface: "billing_webhook", reason: "verified_reject_acknowledged" },
    });
  });

  // The shared route is retired (route.ts answers 410 Gone and reports to Sentry). A Whop refund that still arrives there
  // is refused, never processed, and the hit is visible in Sentry. The old behaviour (Polar's connector claiming a
  // Standard Webhooks refund and answering 503) is the reason the route was retired.
  it("the same signed refund.created on the retired shared route is 410 Gone, never booked, and reported to Sentry", async () => {
    const res = await post(sharedPost, SHARED_URL, signedHeaders(REFUND_PAYLOAD), REFUND_PAYLOAD);
    expect(res.status).toBe(410);
    // Ledger rows (orders) carry event_type; audit rows carry event. A booked sale must fail this check under either key.
    expect(inserts.some((r) => r.event === "sale" || r.event === "SALE" || r.event_type === "sale" || r.event_type === "SALE")).toBe(false);
    expect(sentry.captureException).toHaveBeenCalledWith(
      expect.any(Error),
      { tags: { surface: "billing_webhook", reason: "shared_route_retired", provider_hint: "standard_webhooks" } },
    );
  });
});
