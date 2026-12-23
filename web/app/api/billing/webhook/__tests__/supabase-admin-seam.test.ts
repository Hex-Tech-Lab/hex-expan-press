import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { OrderSchemaError } from "../../../../../../payments/src/ledger";
import type { NextRequest } from "next/server";

const seam = vi.hoisted(() => ({
  getSupabaseAdmin: vi.fn(),
  ops: [] as Array<{ op: "insert" | "upsert"; row: Record<string, unknown>; signal: AbortSignal }>,
}));

vi.mock("../../../../../../payments/src/supabase_admin", () => ({
  getSupabaseAdmin: seam.getSupabaseAdmin,
}));

const sentry = vi.hoisted(() => ({ captureException: vi.fn() }));
vi.mock("@sentry/node", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@sentry/node")>()),
  captureException: sentry.captureException,
}));

import { auditBounded, createWebhookHandler, insertTerminalRejectAudit } from "../handler";

function makeClient() {
  return {
    from: () => ({
      insert: (row: Record<string, unknown>) => ({
        abortSignal: async (signal: AbortSignal) => {
          seam.ops.push({ op: "insert", row, signal });
          return { error: null };
        },
      }),
      upsert: (row: Record<string, unknown>) => ({
        abortSignal: async (signal: AbortSignal) => {
          seam.ops.push({ op: "upsert", row, signal });
          return { error: null };
        },
      }),
    }),
  };
}

describe("billing webhook handler routes audit writes through getSupabaseAdmin()", () => {
  beforeEach(() => {
    seam.ops = [];
    seam.getSupabaseAdmin.mockReset().mockResolvedValue(makeClient());
    sentry.captureException.mockClear();
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("503 audit calls getSupabaseAdmin() and reports 503_audit_env_unset when it returns null", async () => {
    seam.getSupabaseAdmin.mockResolvedValueOnce(null);
    await auditBounded({ reason: "unit_seam", provider: "paddle" });
    expect(seam.getSupabaseAdmin).toHaveBeenCalledTimes(1);
    expect(seam.ops).toHaveLength(0);
    expect(sentry.captureException).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringContaining("SUPABASE_URL or SUPABASE_SECRET_KEY unset") }),
      expect.objectContaining({ tags: expect.objectContaining({ area: "webhook.audit", path: "503_audit_env_unset" }) }),
    );
  });

  it("503 audit inserts via the client returned by getSupabaseAdmin()", async () => {
    await auditBounded({ reason: "unit_seam", provider: "paddle" });
    expect(seam.getSupabaseAdmin).toHaveBeenCalledTimes(1);
    expect(seam.ops).toHaveLength(1);
    expect(seam.ops[0].op).toBe("insert");
    expect(seam.ops[0].row).toEqual({
      event: "WEBHOOK_503_RETRYING",
      details: { reason: "unit_seam", provider: "paddle" },
    });
  });

  it("terminal audit calls getSupabaseAdmin() and reports terminal_audit_env_unset when it returns null", async () => {
    seam.getSupabaseAdmin.mockResolvedValueOnce(null);
    await insertTerminalRejectAudit({}, Buffer.from("{}"), "no_email", new AbortController().signal);
    expect(seam.getSupabaseAdmin).toHaveBeenCalledTimes(1);
    expect(seam.ops).toHaveLength(0);
    expect(sentry.captureException).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringContaining("SUPABASE_URL or SUPABASE_SECRET_KEY unset") }),
      expect.objectContaining({
        tags: expect.objectContaining({ area: "webhook.audit", path: "terminal_audit_env_unset", event: "WEBHOOK_TERMINAL_REJECT" }),
      }),
    );
  });

  it("terminalAck uses the client returned by getSupabaseAdmin()", async () => {
    const handler = createWebhookHandler(
      () => [
        {
          providerName: "paddle",
          canHandleWebhook: () => true,
          parseAndValidateWebhook: async () => {
            throw new OrderSchemaError("bad");
          },
          createCheckout: undefined as never,
        } as never,
      ],
      () => [],
      "paddle",
    );
    const res = await handler(
      new Request("https://expanpress.com/api/billing/webhook/paddle", {
        method: "POST",
        headers: { "paddle-signature": "ts=1;h1=x" },
        body: "{}",
      }) as unknown as NextRequest,
    );
    expect(res.status).toBe(200);
    expect(seam.getSupabaseAdmin).toHaveBeenCalledTimes(1);
    expect(seam.ops).toHaveLength(1);
    expect(seam.ops[0].op).toBe("upsert");
    expect(seam.ops[0].row.event).toBe("WEBHOOK_TERMINAL_REJECT");
  });
});
