import { inspect } from "node:util";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { NextRequest } from "next/server";
import { GLOBAL } from "../../../../../../payments/src/settings_registry";

const state = vi.hoisted(() => ({
  inserts: [] as Array<Record<string, unknown>>,
  signals: [] as AbortSignal[],
  insertImpl: async (_row: Record<string, unknown>, _signal: AbortSignal): Promise<{ error: { message: string } | null }> => ({
    error: null,
  }),
  upsertImpl: async (_row: Record<string, unknown>, _signal: AbortSignal): Promise<{ error: { message: string } | null }> => ({
    error: null,
  }),
}));

vi.mock("@supabase/supabase-js", () => ({
  createClient: () => ({
    from: () => ({
      insert: (row: Record<string, unknown>) => ({
        abortSignal: (signal: AbortSignal) => {
          state.inserts.push({ op: "insert", ...row });
          state.signals.push(signal);
          return state.insertImpl(row, signal);
        },
      }),
      upsert: (row: Record<string, unknown>) => ({
        abortSignal: (signal: AbortSignal) => {
          state.inserts.push({ op: "upsert", ...row });
          state.signals.push(signal);
          return state.upsertImpl(row, signal);
        },
      }),
    }),
  }),
}));

const nodeSentry = vi.hoisted(() => ({ captureException: vi.fn() }));
vi.mock("@sentry/node", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@sentry/node")>()),
  captureException: nodeSentry.captureException,
}));

import { createWebhookHandler } from "../handler";

const URL_ = "https://expanpress.com/api/billing/webhook";
const asNextRequest = (req: Request): NextRequest => req as unknown as NextRequest;

function makeAdapter(overrides: Partial<{
  providerName: string;
  canHandleWebhook: () => boolean;
  parseAndValidateWebhook: (headers: Record<string, string | string[] | undefined>, body: string) => Promise<unknown>;
}> = {}) {
  return {
    providerName: overrides.providerName ?? "paddle",
    canHandleWebhook: overrides.canHandleWebhook ?? (() => true),
    parseAndValidateWebhook:
      overrides.parseAndValidateWebhook ??
      (async () => ({ isValid: true, event: { eventType: "ignored", provider: "paddle" } })),
    createCheckout: undefined as never,
  };
}

describe("billing webhook handler: edge branches", () => {
  beforeEach(() => {
    state.inserts = [];
    state.signals = [];
    state.insertImpl = async () => ({ error: null });
    state.upsertImpl = async () => ({ error: null });
    vi.stubEnv("SUPABASE_URL", "https://supabase.test");
    vi.stubEnv("SUPABASE_SECRET_KEY", "test-secret-key");
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("handles a request with null body (empty Buffer)", async () => {
    let seenBody: string | undefined;
    const handler = createWebhookHandler(() => [
      makeAdapter({
        parseAndValidateWebhook: async (_h, body) => {
          seenBody = body;
          return { isValid: true, event: { eventType: "ignored", provider: "paddle" } };
        },
      }) as never,
    ]);
    const res = await handler(asNextRequest(new Request(URL_, { method: "POST" })));
    expect(res.status).toBe(200);
    expect(seenBody).toBe("");
  });

  it("returns 413 for an oversized stream even when reader.cancel() rejects", async () => {
    const handler = createWebhookHandler(() => [makeAdapter() as never]);
    let released = false;
    const fakeReq = {
      headers: new Headers(),
      body: {
        getReader: () => ({
          read: async () => ({ done: false, value: new Uint8Array(1_048_577) }),
          cancel: async () => {
            throw new Error("cancel failed");
          },
          releaseLock: () => {
            released = true;
          },
        }),
      },
    } as unknown as NextRequest;

    const res = await handler(fakeReq);
    expect(res.status).toBe(413);
    expect(released).toBe(true);
  });

  it("rethrows stream read errors after attempting reader.cancel()", async () => {
    const handler = createWebhookHandler(() => [makeAdapter() as never]);
    let released = false;
    let cancelCalled = false;
    const fakeReq = {
      headers: new Headers(),
      body: {
        getReader: () => ({
          read: async () => {
            throw new Error("stream read failed");
          },
          cancel: async () => {
            cancelCalled = true;
            throw new Error("cancel failed");
          },
          releaseLock: () => {
            released = true;
          },
        }),
      },
    } as unknown as NextRequest;

    await expect(handler(fakeReq)).rejects.toThrow("stream read failed");
    expect(cancelCalled).toBe(true);
    expect(released).toBe(true);
  });

  it("maps WebhookValidationError with an out-of-range httpStatus to 400 and quarantines", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const handler = createWebhookHandler(() => [
      makeAdapter({
        parseAndValidateWebhook: async () => ({ isValid: false, error: "bad", httpStatus: 999 }),
      }) as never,
    ]);
    const res = await handler(
      asNextRequest(new Request(URL_, { method: "POST", headers: { "paddle-signature": "ts=1;h1=x" }, body: "{}" })),
    );
    expect(res.status).toBe(200); // verified terminal reject: recorded, then 2xx (spec D4)
    expect(state.inserts).toHaveLength(1);
    expect(state.inserts[0]).toMatchObject({
      op: "upsert",
      event: "WEBHOOK_TERMINAL_REJECT",
      idempotency_key: expect.stringMatching(/^WEBHOOK_TERMINAL_REJECT:unknown:[0-9a-f]{64}$/),
    });
  });

  it("uses reason 'unknown' and handles malformed JSON in auditContext for non-Error 503 and 422 throws", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const handler503 = createWebhookHandler(() => [
      makeAdapter({
        parseAndValidateWebhook: async () => {
          throw { httpStatus: 503 };
        },
      }) as never,
    ], undefined, "paddle");
    const res503 = await handler503(
      asNextRequest(new Request(URL_, { method: "POST", headers: { "paddle-signature": "ts=1;h1=x" }, body: "not-json{" })),
    );
    expect(res503.status).toBe(503);
    expect(state.inserts[0]).toMatchObject({
      event: "WEBHOOK_503_RETRYING",
      details: { provider: "paddle", reason: "unknown" },
    });

    state.inserts = [];
    const handler422 = createWebhookHandler(() => [
      makeAdapter({
        parseAndValidateWebhook: async () => {
          throw { httpStatus: 422 };
        },
      }) as never,
    ], undefined, "paddle");
    const res422 = await handler422(
      asNextRequest(new Request(URL_, { method: "POST", headers: { "paddle-signature": "ts=1;h1=x" }, body: "not-json{" })),
    );
    expect(res422.status).toBe(200); // verified terminal reject: recorded, then 2xx (spec D4)
    expect(state.inserts[0]).toMatchObject({
      op: "upsert",
      event: "WEBHOOK_TERMINAL_REJECT",
      idempotency_key: expect.stringMatching(/^WEBHOOK_TERMINAL_REJECT:paddle:[0-9a-f]{64}$/),
      details: { provider: "paddle", reason: "unknown" },
    });
  });

  it("returns 503 Retry-After when a switched-off rail verifier throws", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const handler = createWebhookHandler(
      () => [],
      () => [
        makeAdapter({
          providerName: "polar",
          parseAndValidateWebhook: async () => {
            throw new Error("verifier exploded");
          },
        }) as never,
      ],
    );
    const res = await handler(
      asNextRequest(new Request(URL_, { method: "POST", headers: { "webhook-signature": "v1,x" }, body: "{}" })),
    );
    expect(res.status).toBe(503);
    expect(res.headers.get("Retry-After")).toBe(String(GLOBAL.payments.retry_after_seconds));
    expect(state.inserts).toHaveLength(0);
  });

  // PR 206 review: a verifier's error can quote the payload it refused, so only its class and frames may leave the process.
  it("reports a switched-off rail verifier that throws without its message, on the console and in Sentry", async () => {
    nodeSentry.captureException.mockClear();
    const line = vi.spyOn(console, "error").mockImplementation(() => {});
    const BUYER = "buyer-sentinel@example.test";
    const handler = createWebhookHandler(
      () => [],
      () => [
        makeAdapter({
          providerName: "polar",
          parseAndValidateWebhook: async () => {
            throw new TypeError(`cannot read ${BUYER}`, { cause: new Error(`row of ${BUYER}`) });
          },
        }) as never,
      ],
    );
    const res = await handler(asNextRequest(new Request(URL_, { method: "POST", headers: { "webhook-signature": "v1,x" }, body: "{}" })));
    expect(res.status).toBe(503);
    expect(nodeSentry.captureException).toHaveBeenCalledTimes(1);
    const [fault, context] = nodeSentry.captureException.mock.calls[0] as [Error, unknown];
    expect(fault.name).toBe("TypeError");
    expect(context).toMatchObject({ tags: { path: "verifier_threw", provider: "polar" } });
    expect(inspect([fault, context, line.mock.calls], { depth: null })).not.toContain(BUYER);
  });

  it("returns 503 Retry-After when the switched-off audit write throws an exception", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    state.upsertImpl = async () => {
      throw new Error("socket closed");
    };
    const handler = createWebhookHandler(
      () => [],
      () => [makeAdapter({ providerName: "polar" }) as never],
    );
    const res = await handler(
      asNextRequest(new Request(URL_, { method: "POST", headers: { "webhook-signature": "v1,x" }, body: "{}" })),
    );
    expect(res.status).toBe(503);
    expect(res.headers.get("Retry-After")).toBe(String(GLOBAL.payments.retry_after_seconds));
  });

  it("aborts a hung switched-off audit write at http_timeout_ms and returns 503", async () => {
    vi.useFakeTimers();
    state.upsertImpl = () => new Promise(() => {});
    const handler = createWebhookHandler(
      () => [],
      () => [makeAdapter({ providerName: "polar" }) as never],
    );
    const pending = handler(
      asNextRequest(new Request(URL_, { method: "POST", headers: { "webhook-signature": "v1,x" }, body: "{}" })),
    );
    await vi.advanceTimersByTimeAsync(GLOBAL.payments.http_timeout_ms + 1);
    const res = await pending;
    expect(res.status).toBe(503);
    expect(state.signals[0]?.aborted).toBe(true);
  });
});

describe("withheldMessageFault: the generic webhook report carries no error message (cubic P2, PR 170)", () => {
  it("keeps the class, status and stack frames and drops the message", async () => {
    const { withheldMessageFault } = await import("../withheld_message_fault");
    const raw = new TypeError("lookup failed for buyer jane@example.com");
    const fault = withheldMessageFault(raw, 500);
    expect(fault.name).toBe("TypeError");
    expect(fault.message).toContain("500");
    expect(`${fault.message}\n${fault.stack}`).not.toContain("jane@example.com");
    expect(fault.stack?.split("\n").slice(1)).toEqual(raw.stack?.split("\n").filter((l) => /^\s+at /.test(l)));
    expect(withheldMessageFault("plain secret text", 400).message).not.toContain("secret");
  });

  it("names the status and the code of the error and of its cause, and keeps the class name as the name", async () => {
    const { withheldMessageFault } = await import("../withheld_message_fault");
    const cause = Object.assign(new Error("row of jane@example.com"), { code: "23505" });
    const fault = withheldMessageFault(Object.assign(new TypeError("jane@example.com", { cause }), { statusCode: 429, retryable: true }), 503);
    expect(fault.name).toBe("TypeError");
    expect(fault.message).toBe("webhook delivery failed with 503 (TypeError (status 429, retryable)); message withheld because it may carry buyer data");
    expect((fault.cause as Error).message).toBe("caused by Error (code 23505); message withheld");
    const named = withheldMessageFault(Object.assign(new Error("x"), { name: "jane@example.com" }), 500);
    expect(`${named.name}\n${named.message}\n${named.stack}`).not.toContain("jane");
  });

  it.each([
    ["as thrown", undefined, true],
    ["with its message replaced later", "changed", false],
    ["with its message emptied later", "", false],
    ["with its message cut short later", "buyer", false],
  ])("drops message lines that look like stack frames (%s)", async (_name, later, keepsFrames) => {
    const { withheldMessageFault } = await import("../withheld_message_fault");
    const raw = new Error("failed for buyer x\n  at jane@example.com\r\n    at token=abc123 (a.ts:1:2)");
    expect(raw.stack).toContain("jane@example.com"); // Reading it fixes the stack's text; the test runner builds it lazily.
    if (later !== undefined) raw.message = later;
    const cause = withheldMessageFault(new Error("outer", { cause: raw }), 500).cause as Error;
    expect(cause.stack).not.toMatch(/jane@example\.com|abc123/);
    // Real frames survive only when they can be told apart from the message.
    expect((cause.stack ?? "").split("\n").length > 1).toBe(keepsFrames);
  });

  it("keeps frames without a message, with an error code, and of Promise.all", async () => {
    const { withheldMessageFault } = await import("../withheld_message_fault");
    const frames = (err: Error) => withheldMessageFault(err, 500).stack?.split("\n").slice(1);
    expect(frames(new Error(""))?.length).toBeGreaterThan(0);
    const coded = Object.assign(new Error("bad"), { stack: "TypeError [ERR_X]: bad\n    at f (a.ts:1:2)\n    at async Promise.all (index 0)" });
    expect(frames(coded)).toEqual(["    at f (a.ts:1:2)", "    at async Promise.all (index 0)"]);
    expect(frames(Object.assign(new Error("bad"), { stack: undefined }))).toEqual([]);
    expect(frames(Object.assign(new Error("bad"), { stack: "Error: bad" }))).toEqual([]);
  });

  it("keeps the cause chain's classes and frames, with every message withheld and the depth bounded (cubic, PR 175)", async () => {
    const { withheldMessageFault } = await import("../withheld_message_fault");
    const root = new RangeError("row for jane@example.com rejected");
    const middle = new Error("ledger write for jane@example.com failed", { cause: root });
    middle.name = "LedgerDualWriteError";
    const fault = withheldMessageFault(new TypeError("delivery for jane@example.com failed", { cause: middle }), 503);
    const first = fault.cause as Error;
    const second = first.cause as Error;
    expect(first.name).toBe("LedgerDualWriteError");
    expect(second.name).toBe("RangeError");
    expect(second.cause).toBeUndefined();
    expect(second.stack?.split("\n").slice(1)).toEqual(root.stack?.split("\n").filter((l) => /^\s+at /.test(l)));
    for (const link of [fault, first, second]) {
      expect(`${link.message}\n${link.stack}`).not.toContain("jane@example.com");
    }

    let deep: unknown = new Error("bottom");
    for (let i = 0; i < 20; i += 1) deep = new Error(`level ${i}`, { cause: deep });
    let depth = 0;
    for (let link: unknown = withheldMessageFault(deep, 500).cause; link instanceof Error; link = link.cause) depth += 1;
    expect(depth).toBe(5);
  });
});
