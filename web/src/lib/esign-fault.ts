import { createHash } from "node:crypto";
import { WebhookValidationError } from "../../../src/domain/webhook/webhook_errors";
import type { SettingsRegistryPort } from "../../../src/domain/settings/settings.port";
import { reportPaymentFault } from "../../../src/infrastructure/fault_reporter";

// Fault reporter area for every fault of the e-sign webhook and its job routes (a label, not a tunable value).
const AREA = "esign.webhook";

/** Best-effort terminal-reject quarantine insert (sha256 only: the raw body carries signer PII and audit_log must not hold it).
 *  Resolves true only when the row was written. Every failure is reported through the fault reporter. Never throws. */
async function insertTerminalRejectAudit(bodyBuffer: Buffer, err: unknown, signal: AbortSignal): Promise<boolean> {
  try {
    // Not getSupabaseAdmin(): it lives in payments/, which no e-sign (B2B) file may import (payments/test/fault_reporter.test.ts).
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
    const payloadSha256 = createHash("sha256").update(bodyBuffer).digest("hex");
    // One row per payload: a write that outlives its deadline is answered 503, and the repeated delivery must not add a second row.
    const { error } = await supabase
      .from("audit_log")
      .upsert(
        {
          event: "WEBHOOK_TERMINAL_REJECT",
          details: { provider: "esign", reason: err instanceof Error ? err.name : "unknown", payload_sha256: payloadSha256 },
          idempotency_key: `WEBHOOK_TERMINAL_REJECT:esign:${payloadSha256}`,
        },
        { onConflict: "idempotency_key", ignoreDuplicates: true },
      )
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

export interface EsignFault {
  status: number;
  /** Final: the sender is verified and the same delivery would fail again. */
  terminal: boolean;
  /** Context for reportPaymentFault, which the route calls first, before settleEsignFault. */
  report: Parameters<typeof reportPaymentFault>[1];
}

/** What a failed e-sign delivery or job means. */
export function classifyEsignFault(err: unknown): EsignFault {
  // Only the typed refusal is final. The text of any other error may come from a dependency and say anything, so it is worth another try.
  const status = err instanceof WebhookValidationError ? err.httpStatus : 500;
  // A terminal reject is a 4xx other than 401: it is quarantined below and not retried, so it is an error. The
  // classification reads the status only. It relies on the e-sign adapter contract: an unverified sender is rejected with httpStatus
  // 401 (firma.adapter.ts), and a 400 is returned only after the signature verified. The factory's no-adapter fallback also answers
  // 401 (esign.factory.ts). A 401 is an unverified sender, is not quarantined, and stays a warning.
  const terminal = status >= 400 && status < 500 && status !== 401;
  // Every fault is reported, never only logged. A 5xx is an incident (retryable: Firma or QStash retries it). A terminal 4xx is an
  // error (see above). A 401 is a warning.
  return {
    status,
    terminal,
    report: {
      area: AREA,
      level: status >= 500 || terminal ? "error" : "warning",
      tags: { path: status >= 500 ? "server_fault" : "rejected_delivery", status: String(status) },
    },
  };
}

/** Quarantines a final fault and returns the status to answer: the fault's own, or 503 when it is final but could not be put on record. */
export async function settleEsignFault({ status, terminal }: EsignFault, err: unknown, bodyBuffer: Buffer, settingsRegistry: SettingsRegistryPort): Promise<number> {
  let responseStatus = status;
  // Terminal-reject quarantine: a post-authentication 4xx is final (nobody
  // retries it), so the rejected event must be durably recorded. A 401
  // is an UNVERIFIED sender — quarantining those would let unauthenticated
  // traffic force service-role audit_log inserts per request (external
  // review PR #78). If the row is not written (missing env, failed insert,
  // stalled write past the settings budget), the event exists only in this
  // delivery, so the answer is 503 and it is delivered again. The owning decision is
  // ADR 0077 D-3 (base-stack decisions, 12 Dec 2026): an unrecorded e-sign
  // terminal reject answers 503, not 400. A 5xx is a server fault
  // (including a missing FIRMA_WEBHOOK_SECRET): it is retryable and is never
  // written as a terminal reject.
  if (terminal) {
    const recorded = await recordTerminalReject(bodyBuffer, err, settingsRegistry);
    if (!recorded) {
      responseStatus = 503;
      reportPaymentFault(new Error("terminal reject not recorded: answering 503 so it is delivered again"), {
        area: AREA,
        level: "error",
        tags: { path: "terminal_reject_unrecorded", status: String(status) },
      });
    }
  }
  return responseStatus;
}
