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

  it("drops message lines that look like stack frames, also when the message changed later", async () => {
    const { withheldMessageFault } = await import("../withheld_message_fault");
    const raw = new Error("failed\n    at jane@example.com\r\n    at buyer (jane@example.com:1:2)");
    const frames = withheldMessageFault(raw, 500).stack ?? "";
    expect(frames).not.toContain("jane@example.com");
    expect(frames).toMatch(/\n\s+at .*handler-branches/);
    const changed = new Error("failed\n    at jane@example.com");
    void changed.stack;
    changed.message = "other";
    expect(withheldMessageFault(changed, 500).stack).not.toContain("jane@example.com");
  });

  it.each(["other", ""])("keeps no line of a stack whose message was changed to '%s' after it was made", async (message) => {
    const { withheldMessageFault } = await import("../withheld_message_fault");
    for (const line of ["at buyer (jane@example.com:1:2)", "at jane@example.com (native)", "at jane@example.com (<anonymous>)"]) {
      const err = new Error(`failed\n    ${line}`);
      void err.stack;
      err.message = message;
      expect(withheldMessageFault(err, 500).stack).toBe("Error: [message withheld]");
    }
  });

  it.each([
    ["failed\n    at buyer (jane@example.com:1:2)", "failed"],
    ["failed\r\n    at buyer (jane@example.com:1:2)", "failed"],
    ["failed\n    at jane@example.com (/srv/app.js:1:2)", "failed"],
    ["failed\n    at jane@example.com (native)", "failed"],
    ["failed\n    at buyer (/x/jane@example.com:1:2)", "failed"],
    ["failed\n    at buyer (/x/jane@example.com.js:1:2)", "failed"],
    ["failed\n    at buyer (/x/jane@example.com.js:1:2", "failed"],
    ["failed\n    at /x/jane@example.com.js:1:2)", "failed"],
    ["failed\n    at buyer (async /x/jane@example.com.js:1:2)", "failed"],
    ["failed\n    at buyer (/x/jane@example.com%40[1.2.3.4]:1:2)", "failed"],
    ["failed\n    at buyer (/orders/jane@example.com/token:1:2)", "failed"],
    ["failed\n    at buyer (jane@example.com:1:2)", "fail"],
    ["failed     at buyer (jane@example.com:1:2)", "failed"],
    ["\n    at buyer (jane@example.com:1:2)", ""],
  ])("keeps no message line when '%s' was cut to '%s' after the stack was made", async (before, after) => {
    const { withheldMessageFault } = await import("../withheld_message_fault");
    const err = new Error(before);
    void err.stack;
    err.message = after;
    expect(withheldMessageFault(err, 500).stack).not.toContain("jane@example.com");
  });

  // No email address in these, so the frame shape and the line break rule must each refuse them alone.
  it.each(["at buyer_secret_token", "at buyer (/orders/buyer_secret_token:1:2)", "at buyer_secret_token (native)"])("keeps no line without a code file: '%s'", async (line) => {
    const { withheldMessageFault } = await import("../withheld_message_fault");
    const err = new Error(`failed\n    ${line}`);
    void err.stack;
    err.message = "failed";
    expect(withheldMessageFault(err, 500).stack).not.toContain("buyer_secret_token");
  });

  it("keeps no line when the message was cut in the middle of a line", async () => {
    const { withheldMessageFault } = await import("../withheld_message_fault");
    const err = new Error("failed\n    at buyer (/srv/app.js:1:2)");
    void err.stack;
    err.message = "fail";
    expect(withheldMessageFault(err, 500).stack).toBe("Error: [message withheld]");
  });

  it.each([undefined, null, { toString: () => "x", length: 1 }])("survives a message that is not text (%s) and keeps no line", async (message) => {
    const { withheldMessageFault } = await import("../withheld_message_fault");
    const err = new Error(`${String(message)}\n    at buyer (/srv/app.js:1:2)`);
    void err.stack;
    Object.assign(err, { message });
    expect(withheldMessageFault(err, 500).stack).toBe("Error: [message withheld]");
  });

  it("keeps the frame shapes of a deployed function", async () => {
    const { withheldMessageFault } = await import("../withheld_message_fault");
    const frames = [
      "    at async Foo.#bar [as baz] (/var/task/web/app/(shop)/[id]/route.js:1:2)",
      "    at new Client (/var/task/node_modules/.pnpm/@supabase+postgrest-js@2.117.1/node_modules/@supabase/postgrest-js/dist/index.mjs:3:4)",
      "    at process.processTicksAndRejections (node:internal/process/task_queues:105:5)",
      "    at async file:///var/task/web/x.mjs:5:6",
    ];
    const err = new Error("failed");
    err.stack = ["Error: failed", ...frames].join("\n");
    expect(withheldMessageFault(err, 500).stack).toBe(["Error: [message withheld]", ...frames].join("\n"));
  });

  it("keeps the frames of an error without a message", async () => {
    const { withheldMessageFault } = await import("../withheld_message_fault");
    expect(withheldMessageFault(new Error(), 500).stack).toMatch(/\n\s+at .*handler-branches/);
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
