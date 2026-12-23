import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { NextRequest } from "next/server";
import { GLOBAL } from "../../../../../../payments/src/settings_registry";
import { OrderSchemaError } from "../../../../../../payments/src/ledger";

const db = vi.hoisted(() => ({
  calls: [] as Array<{ op: "insert" | "upsert"; row: Record<string, unknown>; signal: AbortSignal }>,
  insertImpl: async (): Promise<{ error: { message: string } | null }> => ({
    error: null,
  }),
  upsertImpl: async (): Promise<{ error: { message: string } | null }> => ({
    error: null,
  }),
}));

vi.mock("@supabase/supabase-js", () => ({
  createClient: () => ({
    from: () => ({
      insert: (row: Record<string, unknown>) => ({
        abortSignal: (signal: AbortSignal) => {
          db.calls.push({ op: "insert", row, signal });
          return db.insertImpl();
        },
      }),
      upsert: (row: Record<string, unknown>) => ({
        abortSignal: (signal: AbortSignal) => {
          db.calls.push({ op: "upsert", row, signal });
          return db.upsertImpl();
        },
      }),
    }),
  }),
}));

const sentry = vi.hoisted(() => ({ captureException: vi.fn() }));
vi.mock("@sentry/node", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@sentry/node")>()),
  captureException: sentry.captureException,
}));

import { auditBounded, createWebhookHandler } from "../handler";

const WEBHOOK_URL = "https://expanpress.com/api/billing/webhook/paddle";
const asReq = (body = "{}") =>
  new Request(WEBHOOK_URL, {
    method: "POST",
    headers: { "paddle-signature": "ts=1;h1=x" },
    body,
  }) as unknown as NextRequest;

function makeAdapter(
  providerName: string,
  parseAndValidateWebhook: () => Promise<unknown>,
) {
  return {
    providerName,
    canHandleWebhook: () => true,
    parseAndValidateWebhook,
    createCheckout: undefined as never,
  };
}

function captureConsole() {
  const errors: string[] = [];
  const warns: string[] = [];
  vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
    errors.push(args.map(String).join(" "));
  });
  vi.spyOn(console, "warn").mockImplementation((...args: unknown[]) => {
    warns.push(args.map(String).join(" "));
  });
  return { errors, warns };
}

// Node reports an unhandled rejection only after the microtasks, so a check must wait a real turn, also under fake timers.
const realSetImmediate = setImmediate;
const eventLoopTurn = () => new Promise<void>((resolve) => realSetImmediate(() => resolve()));

function trackUnhandledRejections() {
  const unhandled: unknown[] = [];
  const listener = (reason: unknown) => {
    unhandled.push(reason);
  };
  process.on("unhandledRejection", listener);
  return {
    unhandled,
    dispose: () => process.off("unhandledRejection", listener),
  };
}

describe("auditBounded", () => {
  let tracker: ReturnType<typeof trackUnhandledRejections>;

  beforeEach(() => {
    db.calls = [];
    db.insertImpl = async () => ({ error: null });
    db.upsertImpl = async () => ({ error: null });
    sentry.captureException.mockClear();
    tracker = trackUnhandledRejections();
    vi.stubEnv("SUPABASE_URL", "https://unit.test.supabase.co");
    vi.stubEnv("SUPABASE_SECRET_KEY", "unit-test-key");
  });

  afterEach(() => {
    tracker.dispose();
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("rejects to the caller when the audit rejects, passes an AbortSignal, and clears the timer", async () => {
    vi.useFakeTimers();
    const boom = new Error("audit insert exploded");
    let seenSignal: AbortSignal | undefined;
    const run = vi.fn((_details, signal: AbortSignal) => {
      seenSignal = signal;
      return Promise.reject(boom);
    });

    await expect(auditBounded({ reason: "test" }, run)).rejects.toBe(boom);

    expect(run).toHaveBeenCalledTimes(1);
    expect(seenSignal).toBeInstanceOf(AbortSignal);
    expect(seenSignal?.aborted).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    await eventLoopTurn();
    expect(tracker.unhandled).toHaveLength(0);
  });

  it("rejects and clears the timer when the audit throws synchronously", async () => {
    vi.useFakeTimers();
    const boom = new Error("audit threw before returning a promise");
    const run = vi.fn((): Promise<void> => {
      throw boom;
    });

    await expect(auditBounded({ reason: "test" }, run)).rejects.toBe(boom);

    expect(run).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("clears the timer when the audit resolves and leaves the signal unaborted", async () => {
    vi.useFakeTimers();
    let seenSignal: AbortSignal | undefined;
    const run = vi.fn((_details, signal: AbortSignal) => {
      seenSignal = signal;
      return Promise.resolve();
    });

    await expect(auditBounded({ reason: "test" }, run)).resolves.toBeUndefined();

    expect(seenSignal).toBeInstanceOf(AbortSignal);
    expect(seenSignal?.aborted).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("aborts and resolves undefined on timeout at the default http_timeout_ms, clearing the timer", async () => {
    vi.useFakeTimers();
    let seenSignal: AbortSignal | undefined;
    const run = vi.fn((_details, signal: AbortSignal) => {
      seenSignal = signal;
      return new Promise<void>(() => {});
    });

    const pending = auditBounded({ reason: "test" }, run);
    await vi.advanceTimersByTimeAsync(GLOBAL.payments.http_timeout_ms - 1);
    expect(seenSignal?.aborted).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    await expect(pending).resolves.toBeUndefined();

    expect(seenSignal?.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("swallows a late rejection after timeout with no unhandledRejection and clears the timer", async () => {
    vi.useFakeTimers();
    let rejectLate!: (err: Error) => void;
    let seenSignal: AbortSignal | undefined;
    const run = vi.fn((_details, signal: AbortSignal) => {
      seenSignal = signal;
      return new Promise<void>((_resolve, reject) => {
        rejectLate = reject;
      });
    });

    const pending = auditBounded({ reason: "test" }, run, 100);
    await vi.advanceTimersByTimeAsync(100);
    await expect(pending).resolves.toBeUndefined();

    expect(seenSignal?.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);

    rejectLate(new Error("late failure after timeout"));
    await eventLoopTurn();
    expect(tracker.unhandled).toHaveLength(0);
  });

  it("default runner (record503Audit): passes signal to query, clears timer, logs and reports nothing on success", async () => {
    vi.useFakeTimers();
    const { errors, warns } = captureConsole();

    await expect(auditBounded({ reason: "in_flight", provider: "paddle", sale_id: "txn_1" })).resolves.toBeUndefined();

    expect(db.calls).toHaveLength(1);
    expect(db.calls[0].op).toBe("insert");
    expect(db.calls[0].row).toEqual({
      event: "WEBHOOK_503_RETRYING",
      details: { reason: "in_flight", provider: "paddle", sale_id: "txn_1" },
    });
    expect(db.calls[0].signal).toBeInstanceOf(AbortSignal);
    expect(db.calls[0].signal.aborted).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    expect(errors).toHaveLength(0);
    expect(warns).toHaveLength(0);
    expect(sentry.captureException).not.toHaveBeenCalled();
  });

  it("default runner (record503Audit): logs and reports insert error with 503_audit_insert_failed tag", async () => {
    vi.useFakeTimers();
    const { errors } = captureConsole();
    db.insertImpl = async () => ({ error: { message: "boom db" } });

    await expect(auditBounded({ reason: "in_flight" })).resolves.toBeUndefined();

    expect(vi.getTimerCount()).toBe(0);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("[webhook.audit]");
    expect(errors[0]).toContain("503 audit insert failed: boom db");
    expect(sentry.captureException).toHaveBeenCalledTimes(1);
    const [err, ctx] = sentry.captureException.mock.calls[0];
    expect((err as Error).message).toBe("503 audit insert failed: boom db");
    expect(ctx).toMatchObject({ tags: { area: "webhook.audit", path: "503_audit_insert_failed" } });
  });

  it("default runner (record503Audit): logs and reports thrown error with 503_audit_exception tag", async () => {
    vi.useFakeTimers();
    const { errors } = captureConsole();
    const boom = new Error("socket reset");
    db.insertImpl = async () => {
      throw boom;
    };

    await expect(auditBounded({ reason: "in_flight" })).resolves.toBeUndefined();

    expect(vi.getTimerCount()).toBe(0);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("[webhook.audit]");
    expect(errors[0]).toContain("socket reset");
    expect(sentry.captureException).toHaveBeenCalledTimes(1);
    const [err, ctx] = sentry.captureException.mock.calls[0];
    expect(err).toBe(boom);
    expect(ctx).toMatchObject({ tags: { area: "webhook.audit", path: "503_audit_exception" } });
  });

  it("default runner (record503Audit): logs and reports unset env with 503_audit_env_unset tag", async () => {
    vi.useFakeTimers();
    vi.stubEnv("SUPABASE_URL", "");
    vi.stubEnv("SUPABASE_SECRET_KEY", "");
    const { errors } = captureConsole();

    await expect(auditBounded({ reason: "in_flight" })).resolves.toBeUndefined();

    expect(db.calls).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("[webhook.audit]");
    expect(errors[0]).toContain("SUPABASE_URL or SUPABASE_SECRET_KEY unset");
    expect(sentry.captureException).toHaveBeenCalledTimes(1);
    const [err, ctx] = sentry.captureException.mock.calls[0];
    expect((err as Error).message).toContain("event=WEBHOOK_503_RETRYING reason=in_flight");
    expect(ctx).toMatchObject({ tags: { area: "webhook.audit", path: "503_audit_env_unset" } });
  });

  it("default runner (record503Audit): aborts on timeout and handles late rejection via fault reporter with no unhandledRejection", async () => {
    vi.useFakeTimers();
    const { errors } = captureConsole();
    const lateErr = new Error("late 503 audit abort error");
    let rejectLate!: (err: Error) => void;
    db.insertImpl = () =>
      new Promise((_resolve, reject) => {
        rejectLate = reject;
      });

    const pending = auditBounded({ reason: "in_flight" }, undefined, 120);
    await vi.advanceTimersByTimeAsync(120);
    await expect(pending).resolves.toBeUndefined();

    expect(db.calls[0].signal.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);

    rejectLate(lateErr);
    await eventLoopTurn();
    expect(tracker.unhandled).toHaveLength(0);
    expect(errors).toHaveLength(1);
    expect(sentry.captureException).toHaveBeenCalledTimes(1);
    expect(sentry.captureException.mock.calls[0][0]).toBe(lateErr);
    expect(sentry.captureException.mock.calls[0][1]).toMatchObject({
      tags: { area: "webhook.audit", path: "503_audit_exception" },
    });
  });
});

describe("audit503 caller characterisation", () => {
  let tracker: ReturnType<typeof trackUnhandledRejections>;

  beforeEach(() => {
    db.calls = [];
    db.insertImpl = async () => ({ error: null });
    sentry.captureException.mockClear();
    tracker = trackUnhandledRejections();
    vi.stubEnv("SUPABASE_URL", "https://unit.test.supabase.co");
    vi.stubEnv("SUPABASE_SECRET_KEY", "unit-test-key");
  });

  afterEach(() => {
    tracker.dispose();
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  const make503Handler = (delayMs = 0) =>
    createWebhookHandler(
      () => [
        makeAdapter("paddle", async () => {
          if (delayMs > 0) vi.advanceTimersByTime(delayMs);
          throw { httpStatus: 503 };
        }) as never,
      ],
      () => [],
      "paddle",
    );

  it("clamps timeout to remaining webhook budget, aborts signal, clears timer, and handles late rejection", async () => {
    vi.useFakeTimers();
    const { errors } = captureConsole();
    let rejectLate!: (err: Error) => void;
    db.insertImpl = () =>
      new Promise((_resolve, reject) => {
        rejectLate = reject;
      });
    const handler = make503Handler(GLOBAL.payments.webhook_total_budget_ms - 50);

    const pending = handler(asReq());
    await vi.advanceTimersByTimeAsync(49);
    expect(db.calls[0].signal.aborted).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    const res = await pending;
    expect(res.status).toBe(503);
    expect(res.headers.get("Retry-After")).toBe(String(GLOBAL.payments.retry_after_seconds));
    expect(db.calls[0].signal.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);

    rejectLate(new Error("late budget abort"));
    await eventLoopTurn();
    expect(tracker.unhandled).toHaveLength(0);
    expect(errors.length).toBeGreaterThanOrEqual(1);
    expect(sentry.captureException).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ tags: expect.objectContaining({ area: "webhook.audit", path: "503_audit_exception" }) }),
    );
  });

  it("skips the insert and reports 503_audit_budget_spent when webhook budget is already exhausted", async () => {
    vi.useFakeTimers();
    const { errors } = captureConsole();
    const handler = make503Handler(GLOBAL.payments.webhook_total_budget_ms + 1);

    const res = await handler(asReq());
    expect(res.status).toBe(503);
    expect(db.calls).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
    expect(errors.some((l) => l.includes("503 audit skipped: webhook budget spent"))).toBe(true);
    expect(sentry.captureException).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ tags: expect.objectContaining({ area: "webhook.audit", path: "503_audit_budget_spent" }) }),
    );
  });
});

describe("auditTerminalBounded caller characterisation: terminalAck", () => {
  let tracker: ReturnType<typeof trackUnhandledRejections>;

  beforeEach(() => {
    db.calls = [];
    db.insertImpl = async () => ({ error: null });
    db.upsertImpl = async () => ({ error: null });
    sentry.captureException.mockClear();
    tracker = trackUnhandledRejections();
    vi.stubEnv("SUPABASE_URL", "https://unit.test.supabase.co");
    vi.stubEnv("SUPABASE_SECRET_KEY", "unit-test-key");
  });

  afterEach(() => {
    tracker.dispose();
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  const makeTerminalHandler = () =>
    createWebhookHandler(
      () => [
        makeAdapter("paddle", async () => {
          throw new OrderSchemaError("sub-cent amount");
        }) as never,
      ],
      () => [],
      "paddle",
    );

  it("success: passes unaborted signal to upsert, clears timer, returns 200 recorded, logs warning and sends Sentry terminal_reject", async () => {
    vi.useFakeTimers();
    const { warns } = captureConsole();

    const res = await makeTerminalHandler()(asReq());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: false, error: "Bad Request", recorded: true });
    expect(db.calls).toHaveLength(1);
    expect(db.calls[0].op).toBe("upsert");
    expect(db.calls[0].row.event).toBe("WEBHOOK_TERMINAL_REJECT");
    expect(db.calls[0].signal).toBeInstanceOf(AbortSignal);
    expect(db.calls[0].signal.aborted).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    expect(warns.some((l) => l.includes("[webhook.terminal_reject]"))).toBe(true);
    expect(sentry.captureException).toHaveBeenCalledTimes(1);
    expect(sentry.captureException.mock.calls[0][1]).toMatchObject({
      level: "warning",
      tags: { area: "webhook.terminal_reject", path: "terminal_reject", provider: "paddle" },
    });
  });

  it("insert error: logs and reports terminal_audit_insert_failed, runs audit503 with terminal_reject_unrecorded, returns 503, clears timer", async () => {
    vi.useFakeTimers();
    const { errors } = captureConsole();
    db.upsertImpl = async () => ({ error: { message: "rls denied" } });

    const res = await makeTerminalHandler()(asReq());
    expect(res.status).toBe(503);
    expect(res.headers.get("Retry-After")).toBe(String(GLOBAL.payments.retry_after_seconds));
    expect(vi.getTimerCount()).toBe(0);
    expect(db.calls.map((c) => c.op)).toEqual(["upsert", "insert"]);
    expect(db.calls[1].row).toMatchObject({
      event: "WEBHOOK_503_RETRYING",
      details: { provider: "paddle", reason: "terminal_reject_unrecorded" },
    });
    expect(errors.some((l) => l.includes("WEBHOOK_TERMINAL_REJECT audit insert failed: rls denied"))).toBe(true);
    expect(sentry.captureException).toHaveBeenCalledTimes(1);
    expect(sentry.captureException.mock.calls[0][1]).toMatchObject({
      tags: { area: "webhook.audit", path: "terminal_audit_insert_failed", event: "WEBHOOK_TERMINAL_REJECT" },
    });
  });

  it("thrown exception: logs and reports terminal_audit_exception, returns 503, clears timer", async () => {
    vi.useFakeTimers();
    const { errors } = captureConsole();
    const boom = new Error("conn refused");
    db.upsertImpl = async () => {
      throw boom;
    };

    const res = await makeTerminalHandler()(asReq());
    expect(res.status).toBe(503);
    expect(vi.getTimerCount()).toBe(0);
    expect(errors.some((l) => l.includes("conn refused"))).toBe(true);
    expect(sentry.captureException).toHaveBeenCalledTimes(1);
    expect(sentry.captureException.mock.calls[0][0]).toBe(boom);
    expect(sentry.captureException.mock.calls[0][1]).toMatchObject({
      tags: { area: "webhook.audit", path: "terminal_audit_exception", event: "WEBHOOK_TERMINAL_REJECT" },
    });
  });

  it("timeout and late rejection: aborts signal at http_timeout_ms, clears timer, returns 503, reports budget spent + late exception, no unhandledRejection", async () => {
    vi.useFakeTimers();
    captureConsole();
    const lateErr = new Error("late terminal reject error");
    let rejectLate!: (err: Error) => void;
    db.upsertImpl = () =>
      new Promise((_resolve, reject) => {
        rejectLate = reject;
      });

    const pending = makeTerminalHandler()(asReq());
    await vi.advanceTimersByTimeAsync(GLOBAL.payments.http_timeout_ms - 1);
    expect(db.calls[0].signal.aborted).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    const res = await pending;
    expect(res.status).toBe(503);
    expect(res.headers.get("Retry-After")).toBe(String(GLOBAL.payments.retry_after_seconds));
    expect(db.calls[0].signal.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    // http_timeout_ms (5000) > webhook_total_budget_ms (3000), so the follow-up audit503 skips as budget spent.
    expect(sentry.captureException).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ tags: expect.objectContaining({ area: "webhook.audit", path: "503_audit_budget_spent" }) }),
    );

    rejectLate(lateErr);
    await eventLoopTurn();
    expect(tracker.unhandled).toHaveLength(0);
    expect(sentry.captureException).toHaveBeenCalledWith(
      lateErr,
      expect.objectContaining({
        tags: expect.objectContaining({ area: "webhook.audit", path: "terminal_audit_exception", event: "WEBHOOK_TERMINAL_REJECT" }),
      }),
    );
  });
});

describe("auditTerminalBounded caller characterisation: refuseSwitchedOffDelivery", () => {
  let tracker: ReturnType<typeof trackUnhandledRejections>;

  beforeEach(() => {
    db.calls = [];
    db.upsertImpl = async () => ({ error: null });
    sentry.captureException.mockClear();
    tracker = trackUnhandledRejections();
    vi.stubEnv("SUPABASE_URL", "https://unit.test.supabase.co");
    vi.stubEnv("SUPABASE_SECRET_KEY", "unit-test-key");
  });

  afterEach(() => {
    tracker.dispose();
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  const makeSwitchedOffHandler = () =>
    createWebhookHandler(
      () => [],
      () => [
        makeAdapter("polar", async () => ({
          isValid: true,
          event: { eventType: "ignored", provider: "polar" },
        })) as never,
      ],
      "polar",
    );

  it("success: passes unaborted signal to upsert, clears timer, returns 200 recorded, logs warning and sends Sentry provider_switched_off", async () => {
    vi.useFakeTimers();
    const { warns } = captureConsole();

    const res = await makeSwitchedOffHandler()(asReq());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: false, error: "Bad Request", recorded: true });
    expect(db.calls).toHaveLength(1);
    expect(db.calls[0].op).toBe("upsert");
    expect(db.calls[0].row.event).toBe("WEBHOOK_PROVIDER_SWITCHED_OFF");
    expect(db.calls[0].signal).toBeInstanceOf(AbortSignal);
    expect(db.calls[0].signal.aborted).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    expect(warns.some((l) => l.includes("[webhook.switched_off]"))).toBe(true);
    expect(sentry.captureException).toHaveBeenCalledTimes(1);
    expect(sentry.captureException.mock.calls[0][1]).toMatchObject({
      level: "warning",
      tags: { area: "webhook.switched_off", path: "provider_switched_off", provider: "polar" },
    });
  });

  it("insert error: logs and reports terminal_audit_insert_failed, returns 503, clears timer", async () => {
    vi.useFakeTimers();
    const { errors } = captureConsole();
    db.upsertImpl = async () => ({ error: { message: "quota exceeded" } });

    const res = await makeSwitchedOffHandler()(asReq());
    expect(res.status).toBe(503);
    expect(res.headers.get("Retry-After")).toBe(String(GLOBAL.payments.retry_after_seconds));
    expect(vi.getTimerCount()).toBe(0);
    expect(errors.some((l) => l.includes("WEBHOOK_PROVIDER_SWITCHED_OFF audit insert failed: quota exceeded"))).toBe(true);
    expect(sentry.captureException).toHaveBeenCalledTimes(1);
    expect(sentry.captureException.mock.calls[0][1]).toMatchObject({
      tags: { area: "webhook.audit", path: "terminal_audit_insert_failed", event: "WEBHOOK_PROVIDER_SWITCHED_OFF" },
    });
  });

  it("unset env: logs and reports terminal_audit_env_unset, returns 503, clears timer", async () => {
    vi.useFakeTimers();
    vi.stubEnv("SUPABASE_URL", "");
    vi.stubEnv("SUPABASE_SECRET_KEY", "");
    const { errors } = captureConsole();

    const res = await makeSwitchedOffHandler()(asReq());
    expect(res.status).toBe(503);
    expect(db.calls).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
    expect(errors.some((l) => l.includes("SUPABASE_URL or SUPABASE_SECRET_KEY unset"))).toBe(true);
    expect(sentry.captureException).toHaveBeenCalledTimes(1);
    expect(sentry.captureException.mock.calls[0][1]).toMatchObject({
      tags: { area: "webhook.audit", path: "terminal_audit_env_unset", event: "WEBHOOK_PROVIDER_SWITCHED_OFF" },
    });
  });

  it("timeout and late rejection: aborts signal at http_timeout_ms, clears timer, returns 503, no unhandledRejection", async () => {
    vi.useFakeTimers();
    captureConsole();
    const lateErr = new Error("late switched-off audit error");
    let rejectLate!: (err: Error) => void;
    db.upsertImpl = () =>
      new Promise((_resolve, reject) => {
        rejectLate = reject;
      });

    const pending = makeSwitchedOffHandler()(asReq());
    await vi.advanceTimersByTimeAsync(GLOBAL.payments.http_timeout_ms - 1);
    expect(db.calls[0].signal.aborted).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    const res = await pending;
    expect(res.status).toBe(503);
    expect(res.headers.get("Retry-After")).toBe(String(GLOBAL.payments.retry_after_seconds));
    expect(db.calls[0].signal.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);

    rejectLate(lateErr);
    await eventLoopTurn();
    expect(tracker.unhandled).toHaveLength(0);
    expect(sentry.captureException).toHaveBeenCalledTimes(1);
    expect(sentry.captureException.mock.calls[0][0]).toBe(lateErr);
    expect(sentry.captureException.mock.calls[0][1]).toMatchObject({
      tags: { area: "webhook.audit", path: "terminal_audit_exception", event: "WEBHOOK_PROVIDER_SWITCHED_OFF" },
    });
  });
});
