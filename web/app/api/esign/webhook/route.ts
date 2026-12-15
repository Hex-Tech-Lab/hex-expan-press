import { NextRequest, NextResponse } from "next/server";
import { createHash } from "node:crypto";
import { EnvSettingsAdapter } from "../../../../../src/adapters/settings/env_settings.adapter";
import { SupabaseAdapter } from "../../../../../src/adapters/database/supabase.adapter";
import { processEsignWebhookUseCase } from "../../../../../src/use_cases/process_esign_webhook";
import { WebhookValidationError } from "../../../../../src/domain/webhook/webhook_errors";
import type { SettingsRegistryPort } from "../../../../../src/domain/settings/settings.port";
import { clientIp } from "../../../../src/lib/client-ip";
import { reportPaymentFault } from "../../../../../src/infrastructure/fault_reporter";

export const runtime = "nodejs";

// Same 1 MiB cap as the billing webhook (Wave 4 contract).
const MAX_BODY_BYTES = 1_048_576;

// Fault reporter area for every e-sign webhook fault (a label, not a tunable value).
const AREA = "esign.webhook";

/** Best-effort terminal-reject quarantine insert (sha256 only: the raw body carries signer PII and audit_log must not hold it).
 *  Resolves true only when the row was written. Every failure is reported through the fault reporter. Never throws. */
async function insertTerminalRejectAudit(bodyBuffer: Buffer, err: unknown, signal: AbortSignal): Promise<boolean> {
  try {
    const url = process.env.SUPABASE_URL;
    const key = process.env.SUPABASE_SECRET_KEY;
    if (!url || !key) {
      reportPaymentFault(new Error("terminal-reject quarantine skipped: SUPABASE_URL or SUPABASE_SECRET_KEY unset"), {
        area: AREA,
        tags: { path: "quarantine_env_unset" },
      });
      return false;
    }
    const { createClient } = await import("@supabase/supabase-js");
    const supabase = createClient(url, key);
    const { error } = await supabase
      .from("audit_log")
      .insert({
        event: "WEBHOOK_TERMINAL_REJECT",
        details: {
          provider: "esign",
          reason: err instanceof Error ? err.name : "unknown",
          payload_sha256: createHash("sha256").update(bodyBuffer).digest("hex"),
        },
      })
      .abortSignal(signal);
    if (error) {
      reportPaymentFault(new Error(`terminal-reject quarantine insert failed: ${error.message}`), {
        area: AREA,
        tags: { path: "quarantine_insert_failed" },
      });
      return false;
    }
    return true;
  } catch (qErr) {
    reportPaymentFault(qErr, { area: AREA, tags: { path: "quarantine_exception" } });
    return false;
  }
}

/** Writes the terminal-reject quarantine within the e-sign budget `terminalRejectAuditTimeoutMs`, read through the settings port.
 *  Resolves true only when the row was written. A stalled write, an unreadable or invalid budget, or a failed write resolves
 *  false, and the caller answers 503 so Firma redelivers. Never throws. */
async function recordTerminalReject(bodyBuffer: Buffer, err: unknown, settings: SettingsRegistryPort): Promise<boolean> {
  let timeoutMs: number;
  try {
    timeoutMs = (await settings.getPortalSettings()).esign.terminalRejectAuditTimeoutMs;
  } catch (settingsErr) {
    reportPaymentFault(settingsErr, { area: AREA, tags: { path: "settings_read_failed" } });
    return false;
  }
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) {
    reportPaymentFault(new Error(`terminalRejectAuditTimeoutMs is not a positive integer (${String(timeoutMs)})`), {
      area: AREA,
      tags: { path: "settings_invalid" },
    });
    return false;
  }
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => { controller.abort(); resolve(false); }, timeoutMs);
  });
  try {
    return await Promise.race([insertTerminalRejectAudit(bodyBuffer, err, controller.signal), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

async function readBodyCapped(request: NextRequest): Promise<Buffer | null> {
  if (!request.body) return Buffer.alloc(0);
  const reader = request.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_BODY_BYTES) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(Buffer.from(value));
    }
    return Buffer.concat(chunks);
  } catch (err) {
    await reader.cancel().catch(() => {});
    throw err;
  } finally {
    reader.releaseLock();
  }
}

/**
 * E-sign webhook (Wave 6, native route handler — replaces the shim-bridged
 * legacy handler). Firma HMAC verification is fail-closed (Wave 5.1): an
 * unconfigured FIRMA_WEBHOOK_SECRET rejects, never skips validation.
 */
export async function POST(request: NextRequest): Promise<NextResponse> {
  const bodyBuffer = await readBodyCapped(request);
  if (bodyBuffer === null) {
    return NextResponse.json({ ok: false, error: "Payload Too Large" }, { status: 413 });
  }
  const body = bodyBuffer.toString("utf8");

  const ip = clientIp(request.headers);
  const userAgent = request.headers.get("user-agent") ?? "";
  // The settings adapter only reads deploy config, so building it cannot fail. It sits outside the failure boundary so the
  // catch below can read the terminal-reject budget.
  const settingsRegistry = new EnvSettingsAdapter();

  try {
    // Constructed inside the failure boundary: a missing SUPABASE_* env must give a
    // controlled 500 (Firma retries), not an unhandled crash (HEX-EXPAN-PRESS-2).
    const database = new SupabaseAdapter();
    await processEsignWebhookUseCase({ body, headers: Object.fromEntries(request.headers), ip, userAgent }, settingsRegistry, database);
    return NextResponse.json({ ok: true });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    // Typed classification first (sprint-10 F5): error prose is no longer
    // load-bearing. The substring check below is a deprecated fallback kept
    // one release for any legacy error path that still classifies by prose.
    let status: number;
    if (err instanceof WebhookValidationError) {
      status = err.httpStatus;
    } else if (message.includes("validation failed")) {
      status = 400;
    } else {
      status = 500;
    }
    // A terminal reject is a 4xx other than 401: it is quarantined below and Firma stops retrying it, so it is an error. The
    // classification reads the status only. It relies on the e-sign adapter contract: an unverified sender is rejected with httpStatus
    // 401 (firma.adapter.ts), and a 400 is returned only after the signature verified. The factory's no-adapter fallback has no
    // httpStatus (esign.factory.ts), so it is answered 400 here. A 401 is an unverified sender, is not quarantined, and stays a warning.
    const terminal = status >= 400 && status < 500 && status !== 401;
    // Every fault is reported, never only logged. A 5xx is an incident (retryable: Firma retries it). A terminal 4xx is an
    // error (see above). A 401 is a warning.
    reportPaymentFault(err, {
      area: AREA,
      level: status >= 500 || terminal ? "error" : "warning",
      tags: { path: status >= 500 ? "server_fault" : "rejected_delivery", status: String(status) },
    });
    let responseStatus = status;
    // Terminal-reject quarantine: a post-authentication 4xx is final (Firma
    // stops retrying), so the rejected event must be durably recorded. A 401
    // is an UNVERIFIED sender — quarantining those would let unauthenticated
    // traffic force service-role audit_log inserts per request (external
    // review PR #78). If the row is not written (missing env, failed insert,
    // stalled write past the settings budget), the event exists only in this
    // delivery, so the answer is 503 and Firma redelivers. The owning decision is
    // ADR 0077 D-3 (base-stack decisions, 12 Dec 2026): an unrecorded e-sign
    // terminal reject answers 503, not 400. A 5xx is a server fault
    // (including a missing FIRMA_WEBHOOK_SECRET): it is retryable and is never
    // written as a terminal reject.
    if (terminal) {
      const recorded = await recordTerminalReject(bodyBuffer, err, settingsRegistry);
      if (!recorded) {
        responseStatus = 503;
        reportPaymentFault(new Error("terminal reject not recorded: answering 503 so Firma redelivers"), {
          area: AREA,
          level: "error",
          tags: { path: "terminal_reject_unrecorded", status: String(status) },
        });
      }
    }
    const error = responseStatus === 500 ? "Internal Server Error" : responseStatus === 503 ? "Service Unavailable" : "Bad Request";
    return NextResponse.json({ ok: false, error }, { status: responseStatus });
  }
}
