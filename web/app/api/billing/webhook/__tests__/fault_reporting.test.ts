// PR1 gate fixes H4 (audit and config failures reach the fault reporter, not the console alone), H3 (a generic webhook
// failure is reported), M1 (an unknown or unfactored route is reported before its 404). Every fault line is written by
// reportPaymentFault, so the console line starts with its area tag: "[webhook.*]".
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";

const supabaseState = vi.hoisted(() => ({ insertError: null as null | { message: string } }));

vi.mock("@supabase/supabase-js", () => ({
  createClient: () => ({
    from: () => ({
      insert: () => {
        const result = Promise.resolve({ error: supabaseState.insertError });
        return Object.assign(result, { abortSignal: () => result });
      },
    }),
  }),
}));

// H3: force a generic (non-validation) failure out of the use case, so the handler's generic branch runs.
const useCaseState = vi.hoisted(() => ({ error: null as null | Error }));
vi.mock("../../../../../../src/use_cases/billing/process_billing_webhook", () => ({
  processBillingWebhookUseCase: async () => {
    if (useCaseState.error) throw useCaseState.error;
    return undefined;
  },
}));

// The fault reporter sends to @sentry/node. This spy lets the tests assert the Sentry event itself, not only the console line.
const nodeSentry = vi.hoisted(() => ({ captureException: vi.fn() }));
vi.mock("@sentry/node", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@sentry/node")>()),
  captureException: nodeSentry.captureException,
}));

import { auditBounded, insertTerminalRejectAudit } from "../handler";
import { createWebhookHandler } from "../handler";
import { buildWebhookVerifiers, isRegistryRouteFault, verifiedProviderNames, webhookEndpoint } from "../verifiers";
import { GLOBAL, PAYMENT_PROVIDERS } from "../../../../../../payments/src/settings_registry";
import { POST as routePost } from "../[route]/route";
import { resetUnknownRouteReportsForTest } from "../unknown_route_dedupe";
import { BookingSwitchOffError, WebhookValidationError } from "../../../../../../src/domain/webhook/webhook_errors";

function captureLines(): string[] {
  const lines: string[] = [];
  const sink = (...args: unknown[]) => { lines.push(args.map(String).join(" ")); };
  vi.spyOn(console, "error").mockImplementation(sink);
  vi.spyOn(console, "warn").mockImplementation(sink);
  return lines;
}

describe("billing webhook audit failures reach the fault reporter (PR1 gate H4)", () => {
  beforeEach(() => {
    supabaseState.insertError = null;
    useCaseState.error = null;
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("H4: a 503 audit with SUPABASE env unset is reported (area webhook.audit), not only logged", async () => {
    vi.stubEnv("SUPABASE_URL", "");
    vi.stubEnv("SUPABASE_SECRET_KEY", "");
    const lines = captureLines();
    await auditBounded({ reason: "unit" });
    expect(lines.some((l) => l.startsWith("[webhook.audit]"))).toBe(true);
  });

  it("H4: a 503 audit whose insert returns an error is reported (area webhook.audit)", async () => {
    vi.stubEnv("SUPABASE_URL", "https://unit.test.supabase.co");
    vi.stubEnv("SUPABASE_SECRET_KEY", "unit-test-key");
    supabaseState.insertError = { message: "insert rejected by test" };
    const lines = captureLines();
    await auditBounded({ reason: "unit" });
    expect(lines.some((l) => l.startsWith("[webhook.audit]"))).toBe(true);
  });

  it("H4: a terminal-reject audit with SUPABASE env unset is reported (area webhook.audit)", async () => {
    vi.stubEnv("SUPABASE_URL", "");
    vi.stubEnv("SUPABASE_SECRET_KEY", "");
    const lines = captureLines();
    await insertTerminalRejectAudit({}, Buffer.from("{}"), "unit", new AbortController().signal);
    expect(lines.some((l) => l.startsWith("[webhook.audit]"))).toBe(true);
  });

  it("H4: a terminal-reject audit whose insert returns an error is reported (area webhook.audit)", async () => {
    vi.stubEnv("SUPABASE_URL", "https://unit.test.supabase.co");
    vi.stubEnv("SUPABASE_SECRET_KEY", "unit-test-key");
    supabaseState.insertError = { message: "insert rejected by test" };
    const lines = captureLines();
    await insertTerminalRejectAudit({}, Buffer.from("{}"), "unit", new AbortController().signal);
    expect(lines.some((l) => l.startsWith("[webhook.audit]"))).toBe(true);
  });

  it("H3: a generic server failure in the webhook is reported (area webhook.generic), not only logged", async () => {
    vi.stubEnv("SUPABASE_URL", "");
    vi.stubEnv("SUPABASE_SECRET_KEY", "");
    useCaseState.error = new Error("generic webhook failure (unit)");
    const lines = captureLines();
    const handler = createWebhookHandler(() => [], () => [], "paddle");
    const req = new NextRequest("https://expanpress.com/api/billing/webhook/paddle", { method: "POST", body: "{}", headers: {} });
    const res = await handler(req);
    expect(res.status).toBe(500);
    expect(lines.some((l) => l.startsWith("[webhook.generic]"))).toBe(true);
  });

  it("a booking refused at the engine seam is reported there once: the handler sends no second Sentry event for it, and still answers 500", async () => {
    vi.stubEnv("SUPABASE_URL", "");
    vi.stubEnv("SUPABASE_SECRET_KEY", "");
    useCaseState.error = new BookingSwitchOffError("sale s1: sandbox booking is switched off; refused");
    nodeSentry.captureException.mockClear();
    captureLines();
    const handler = createWebhookHandler(() => [], () => [], "paddle");
    const req = new NextRequest("https://expanpress.com/api/billing/webhook/paddle", { method: "POST", body: "{}", headers: {} });
    const res = await handler(req);
    expect(res.status).toBe(500);
    expect(nodeSentry.captureException).not.toHaveBeenCalled();
  });
});

describe("unknown or unfactored webhook routes are reported before the 404 (PR1 gate M1)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("M1: an unknown route answers 404 Not Found and is reported (area webhook.route)", async () => {
    const lines = captureLines();
    const req = new NextRequest("https://expanpress.com/api/billing/webhook/no-such-route", { method: "POST", body: "{}" });
    const res = await routePost(req, { params: Promise.resolve({ route: "no-such-route" }) });
    expect(res.status).toBe(404);
    expect(lines.some((l) => l.startsWith("[webhook.route]"))).toBe(true);
  });

  it("M1: an attacker-controlled route segment never reaches the Sentry message; it is a sanitised, truncated tag", async () => {
    nodeSentry.captureException.mockClear();
    const hostile = `${"x".repeat(300)}\n[injected] <script>`;
    const req = new NextRequest("https://expanpress.com/api/billing/webhook/probe", { method: "POST", body: "{}" });
    const res = await routePost(req, { params: Promise.resolve({ route: hostile }) });
    expect(res.status).toBe(404);
    expect(nodeSentry.captureException).toHaveBeenCalledTimes(1);
    const [reported, options] = nodeSentry.captureException.mock.calls[0] as [Error, { level: string; tags: Record<string, string> }];
    expect(reported.message).toBe("webhook route names no endpoint with a reviewed verifier; answered 404 Not Found");
    expect(options.level).toBe("warning");
    expect(options.tags).toMatchObject({ area: "webhook.route", path: "unknown_route" });
    expect(options.tags.route).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(options.tags.route).toHaveLength(64);
  });

  it("the route tag is cut to the registry key route_tag_max_chars (PR1 convergence item 2), not a code constant", async () => {
    const payments = GLOBAL.payments as { route_tag_max_chars?: number };
    const saved = payments.route_tag_max_chars;
    payments.route_tag_max_chars = 20;
    try {
      nodeSentry.captureException.mockClear();
      const req = new NextRequest("https://expanpress.com/api/billing/webhook/probe", { method: "POST", body: "{}" });
      await routePost(req, { params: Promise.resolve({ route: "r".repeat(100) }) });
      expect(nodeSentry.captureException).toHaveBeenCalledTimes(1);
      const [, options] = nodeSentry.captureException.mock.calls[0] as [Error, { tags: Record<string, string> }];
      expect(options.tags.route).toBe("r".repeat(20));
    } finally {
      payments.route_tag_max_chars = saved;
    }
  });

  describe("SF-1: one Sentry event per distinct unknown route per process, a console line on every request", () => {
    beforeEach(() => {
      resetUnknownRouteReportsForTest();
      nodeSentry.captureException.mockClear();
    });

    const postUnknown = (route: string) =>
      routePost(new NextRequest(`https://expanpress.com/api/billing/webhook/${route}`, { method: "POST", body: "{}" }), {
        params: Promise.resolve({ route }),
      });

    it("the same unknown route is sent to Sentry once, and writes a console line on all three requests", async () => {
      const lines = captureLines();
      for (let i = 0; i < 3; i++) {
        expect((await postUnknown("dedupe-probe")).status).toBe(404);
      }
      expect(nodeSentry.captureException).toHaveBeenCalledTimes(1);
      expect(lines.filter((l) => l.startsWith("[webhook.route]"))).toHaveLength(3);
    });

    it("a different unknown route is sent to Sentry once more", async () => {
      captureLines();
      await postUnknown("dedupe-a");
      await postUnknown("dedupe-b");
      await postUnknown("dedupe-a");
      expect(nodeSentry.captureException).toHaveBeenCalledTimes(2);
    });

    it("the bound is the registry key unknown_route_sentry_max_tags: once reached, new distinct routes stay console-only and never evict", async () => {
      const lines = captureLines();
      const payments = GLOBAL.payments as { unknown_route_sentry_max_tags?: number };
      const saved = payments.unknown_route_sentry_max_tags;
      payments.unknown_route_sentry_max_tags = 2;
      try {
        await postUnknown("cap-a");
        await postUnknown("cap-b");
        await postUnknown("cap-c");
        await postUnknown("cap-a");
        expect(nodeSentry.captureException).toHaveBeenCalledTimes(2);
        expect(lines.filter((l) => l.startsWith("[webhook.route]"))).toHaveLength(4);
      } finally {
        payments.unknown_route_sentry_max_tags = saved;
      }
    });

    it("unauthenticated 401 and senderVerified=false rejects on known routes deduplicate Sentry events via the shared dedupe helper", async () => {
      vi.stubEnv("SUPABASE_URL", "");
      vi.stubEnv("SUPABASE_SECRET_KEY", "");
      const lines = captureLines();
      const req = () =>
        new NextRequest("https://expanpress.com/api/billing/webhook/whop", { method: "POST", body: "{}", headers: {} });

      // 401 reject on named provider "whop": reported once, second request is console-only.
      useCaseState.error = Object.assign(new Error("bad sig"), { httpStatus: 401 });
      const hWhop = createWebhookHandler(() => [], () => [], "whop");
      expect((await hWhop(req())).status).toBe(401);
      expect((await hWhop(req())).status).toBe(401);
      expect(nodeSentry.captureException).toHaveBeenCalledTimes(1);

      // senderVerified=false (400) with undefined endpointProvider: reported once, second request is console-only.
      useCaseState.error = Object.assign(new WebhookValidationError("unclaimed", 400), { senderVerified: false });
      const hUnknown = createWebhookHandler(() => [], () => []);
      expect((await hUnknown(req())).status).toBe(400);
      expect((await hUnknown(req())).status).toBe(400);
      expect(nodeSentry.captureException).toHaveBeenCalledTimes(2);
      expect(lines.filter((l) => l.startsWith("[webhook.generic]"))).toHaveLength(4);
    });
  });

  it("M1: a registered provider with no reviewed verifier is reported once per process by buildWebhookVerifiers (area webhook.verifier)", () => {
    nodeSentry.captureException.mockClear();
    const lines = captureLines();
    const input = { ghostrail: { route: "ghost-route" } } as unknown as typeof PAYMENT_PROVIDERS;
    const verifiers = buildWebhookVerifiers(input);
    expect(verifiers).toHaveLength(0);
    expect(lines.some((l) => l.startsWith("[webhook.verifier]"))).toBe(true);
    expect(nodeSentry.captureException).toHaveBeenCalledTimes(1);

    // Second call for the same provider in the same process logs console.warn only, no second Sentry event.
    buildWebhookVerifiers(input);
    expect(nodeSentry.captureException).toHaveBeenCalledTimes(1);
    expect(lines.filter((l) => l.startsWith("[webhook.verifier]"))).toHaveLength(2);
  });

  it("verifiedProviderNames computes directly from VERIFIER_FACTORIES & PAYMENT_PROVIDERS without firing Sentry warnings for non-payment keys", () => {
    nodeSentry.captureException.mockClear();
    const registry = PAYMENT_PROVIDERS as unknown as Record<string, unknown>;
    registry.hikerapi = { route: "hikerapi" };
    try {
      const names = verifiedProviderNames();
      expect(names.has("whop")).toBe(true);
      expect(names.has("hikerapi")).toBe(false);
      expect(nodeSentry.captureException).not.toHaveBeenCalled();
    } finally {
      delete registry.hikerapi;
    }
  });

  it("M1: a route whose provider has no reviewed verifier is reported by webhookEndpoint (area webhook.verifier)", () => {
    const lines = captureLines();
    const registry = PAYMENT_PROVIDERS as unknown as Record<string, unknown>;
    registry.ghostrail = { route: "ghost-route-unit" };
    try {
      expect(webhookEndpoint("ghost-route-unit")).toBeUndefined();
    } finally {
      delete registry.ghostrail;
    }
    expect(lines.some((l) => l.startsWith("[webhook.verifier]"))).toBe(true);
  });

  it("cubic P1 (PR 170): a route two providers claim serves neither, is reported once, and neither provider takes a buyer", () => {
    nodeSentry.captureException.mockClear();
    const registry = PAYMENT_PROVIDERS as unknown as Record<string, { route: string }>;
    const original = registry.paddle.route;
    registry.paddle = { ...registry.paddle, route: registry.whop.route };
    try {
      expect(webhookEndpoint(registry.whop.route)).toBeUndefined();
      expect(webhookEndpoint(registry.whop.route)).toBeUndefined();
      expect(isRegistryRouteFault(registry.whop.route)).toBe(true);
      const names = verifiedProviderNames();
      expect(names.has("whop")).toBe(false);
      expect(names.has("paddle")).toBe(false);
      const ambiguous = nodeSentry.captureException.mock.calls.filter(([err]) => String((err as Error).message).includes("is claimed by providers"));
      expect(ambiguous).toHaveLength(1);
    } finally {
      registry.paddle = { ...registry.paddle, route: original };
    }
    expect(webhookEndpoint("whop")?.adapter.providerName).toBe("whop");
  });

  it("cubic P1 (PR 170): a provider with a verifier but no usable route is not verified, and is reported once", () => {
    nodeSentry.captureException.mockClear();
    const registry = PAYMENT_PROVIDERS as unknown as Record<string, { route: unknown }>;
    const original = registry.payhip.route;
    try {
      for (const bad of [undefined, "", "pay hip", "a/b"]) {
        registry.payhip = { ...registry.payhip, route: bad };
        expect(verifiedProviderNames().has("payhip"), String(bad)).toBe(false);
      }
      const noRoute = nodeSentry.captureException.mock.calls.filter(([err]) => String((err as Error).message).includes("no usable webhook route"));
      expect(noRoute).toHaveLength(1);
    } finally {
      registry.payhip = { ...registry.payhip, route: original };
    }
    expect(verifiedProviderNames().has("payhip")).toBe(true);
  });

  it("cubic (PR 175): a configured route that is not a usable token counts as a registry fault, so the route handler stays quiet", () => {
    const registry = PAYMENT_PROVIDERS as unknown as Record<string, { route: unknown }>;
    const original = registry.payhip.route;
    try {
      registry.payhip = { ...registry.payhip, route: "pay.hip" };
      expect(isRegistryRouteFault("pay.hip")).toBe(true);
    } finally {
      registry.payhip = { ...registry.payhip, route: original };
    }
    expect(isRegistryRouteFault("pay.hip")).toBe(false);
  });

  it("cubic (PR 175): a route with no reviewed verifier is reported as a warning, not an error", () => {
    nodeSentry.captureException.mockClear();
    const registry = PAYMENT_PROVIDERS as unknown as Record<string, unknown>;
    registry.ghostrail3 = { route: "ghost-route-level" };
    try {
      expect(webhookEndpoint("ghost-route-level")).toBeUndefined();
    } finally {
      delete registry.ghostrail3;
    }
    const [, options] = nodeSentry.captureException.mock.calls[0] as [Error, { level: string }];
    expect(options.level).toBe("warning");
  });

  it("cubic P2 (PR 170): a route with no reviewed verifier is reported once per route, then console only", () => {
    nodeSentry.captureException.mockClear();
    const registry = PAYMENT_PROVIDERS as unknown as Record<string, unknown>;
    registry.ghostrail2 = { route: "ghost-route-twice" };
    try {
      expect(webhookEndpoint("ghost-route-twice")).toBeUndefined();
      expect(webhookEndpoint("ghost-route-twice")).toBeUndefined();
      expect(isRegistryRouteFault("ghost-route-twice")).toBe(true);
    } finally {
      delete registry.ghostrail2;
    }
    expect(nodeSentry.captureException).toHaveBeenCalledTimes(1);
    expect(isRegistryRouteFault("not-a-provider")).toBe(false);
  });
});
