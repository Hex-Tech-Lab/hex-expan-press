import { NextRequest, NextResponse } from "next/server";
import { createHash } from "node:crypto";
import { processBillingWebhookUseCase } from "../../../../../src/use_cases/billing/process_billing_webhook";
import { WebhookValidationError } from "../../../../../src/domain/webhook/webhook_errors";
import { OrderSchemaError } from "../../../../../payments/src/ledger";
import { GLOBAL } from "../../../../../payments/src/settings_registry";
import { revokeDownloadLinks, type RefundedAmount, type RefundNotice } from "../../../../../payments/src/link_revocation";
import { currencyMinorUnits } from "../../../../../payments/src/sale_snapshot";
import type { BillingEvent, RefundIssuedEvent } from "../../../../../src/domain/payments/payments.port";
import { budgetLeftMs, requestSignal, webhookDeadlineAt } from "../../../../../payments/src/webhook_budget";
import { reportPaymentFault } from "../../../../../payments/src/fault_reporter";
import { claimUnknownRouteReport } from "./unknown_route_dedupe";
import { withheldMessageFault } from "./withheld_message_fault";

// Fault reporter areas for the webhook handler (labels, not tunable values).
const WEBHOOK_AUDIT_AREA = "webhook.audit";
const WEBHOOK_GENERIC_AREA = "webhook.generic";
const WEBHOOK_SWITCHED_OFF_AREA = "webhook.switched_off";

type AuditContext = { provider?: string; sale_id?: string; refund_id?: string };

/**
 * Best-effort audit trail for 503 retry responses (event WEBHOOK_503_RETRYING).
 * An insert failure must NEVER change the response — the 503 already tells the
 * provider to retry; losing an audit row is strictly better than corrupting the
 * retry contract. Uses the service-role key server-side only (audit_log has RLS
 * on with no client policies).
 */
async function record503Audit(details: AuditContext & { reason: string }, signal: AbortSignal): Promise<void> {
  try {
    const url = process.env.SUPABASE_URL;
    const key = process.env.SUPABASE_SECRET_KEY;
    if (!url || !key) {
      // Unconfigured Supabase: nothing durable to write. Reported so the missing row is visible to operators.
      reportPaymentFault(new Error(`503 audit skipped: SUPABASE_URL or SUPABASE_SECRET_KEY unset (event=WEBHOOK_503_RETRYING reason=${details.reason})`), {
        area: WEBHOOK_AUDIT_AREA,
        tags: { path: "503_audit_env_unset" },
      });
      return;
    }
    const { createClient } = await import("@supabase/supabase-js");
    const supabase = createClient(url, key);
    const { error } = await supabase.from("audit_log").insert({ event: "WEBHOOK_503_RETRYING", details }).abortSignal(signal);
    if (error) {
      reportPaymentFault(new Error(`503 audit insert failed: ${error.message}`), { area: WEBHOOK_AUDIT_AREA, tags: { path: "503_audit_insert_failed" } });
    }
  } catch (err) {
    reportPaymentFault(err, { area: WEBHOOK_AUDIT_AREA, tags: { path: "503_audit_exception" } });
  }
}

/** Run the 503 audit for at most `timeoutMs` (default payments.http_timeout_ms), then abort the insert so a stalled Supabase
 *  can't pile up open requests. The race keeps the response bounded even if the abort doesn't settle promptly. */
export async function auditBounded(
  details: AuditContext & { reason: string },
  run: typeof record503Audit = record503Audit,
  timeoutMs: number = GLOBAL.payments.http_timeout_ms,
): Promise<void> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(() => { controller.abort(); resolve(); }, timeoutMs);
  });
  // .finally, not try/finally: eslint-plugin-security-node crashes on a TryStatement with no catch.
  // The async wrapper turns a synchronous throw from run into a rejection, so .finally still clears the timer.
  await Promise.race([(async () => run(details, controller.signal))(), timeout]).finally(() => clearTimeout(timer));
}

/** The 503 audit, bounded by what is left of the request budget (payments.webhook_total_budget_ms). The answer goes out first:
 *  once the budget is spent the audit is skipped, and the held delivery claim is what an operator reconciles. */
async function audit503(details: AuditContext & { reason: string }, deadlineAt: number): Promise<void> {
  const left = budgetLeftMs(deadlineAt);
  if (left <= 0) {
    reportPaymentFault(new Error(`503 audit skipped: webhook budget spent (event=WEBHOOK_503_RETRYING reason=${details.reason})`), {
      area: WEBHOOK_AUDIT_AREA,
      tags: { path: "503_audit_budget_spent" },
    });
    return;
  }
  await auditBounded(details, record503Audit, Math.min(GLOBAL.payments.http_timeout_ms, left));
}

// Webhooks are small JSON bodies (KBs) — cap buffering at 1 MiB (the Wave 4
// contract carried over from the shim era) so a flood of oversized POSTs
// cannot create memory pressure.
const MAX_BODY_BYTES = 1_048_576;

/** Streams the request body with the byte cap enforced mid-read. */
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
 * Billing webhook (Wave 6, native route handler — replaces the shim-bridged
 * legacy handler). Signature-based provider routing with strict HMAC
 * verification (fail-closed, verified in Wave 5.1); raw body comes from
 * request.text() byte-exactly.
 */
export type WebhookAdapters = Parameters<typeof processBillingWebhookUseCase>[1];

/** Audit events written for a terminal 4xx: a rejected payload, or a verified delivery for a switched-off rail. */
type TerminalAuditEvent = "WEBHOOK_TERMINAL_REJECT" | "WEBHOOK_PROVIDER_SWITCHED_OFF";

/** Handler factory: production wires the real providers below; tests inject a signed fixture adapter.
 *  `buildSwitchedOffAdapters` are the verifiers of switched-off rails: they only recognise a signed delivery
 *  for a switched-off rail so it can be recorded for manual review. */
export function createWebhookHandler(
  buildAdapters: () => WebhookAdapters,
  buildSwitchedOffAdapters: () => WebhookAdapters = () => [],
  endpointProvider?: string,
): (request: NextRequest) => Promise<NextResponse> {
  return (request) => handleWebhook(request, buildAdapters(), buildSwitchedOffAdapters(), endpointProvider);
}

async function handleWebhook(
  request: NextRequest,
  adapters: WebhookAdapters,
  switchedOffAdapters: WebhookAdapters,
  endpointProvider: string | undefined,
): Promise<NextResponse> {
  // One overall deadline for this request, counted from its start (payments.webhook_total_budget_ms). The sale write is never cut
  // short; the lookup, link and receipt take only what is left, and past it the answer is a 503 with Retry-After.
  const deadlineAt = webhookDeadlineAt();
  const bodyBuffer = await readBodyCapped(request);
  if (bodyBuffer === null) {
    return NextResponse.json({ ok: false, error: "Payload Too Large" }, { status: 413 });
  }
  const body = bodyBuffer.toString("utf8");
  const headers = Object.fromEntries(request.headers);

  try {
    const outcome = await processBillingWebhookUseCase({ headers, body, deadlineAt }, adapters);
    // Adjustment-id collision, already stored in the reconciliation inbox (public.webhook_conflicts, with the audit flag):
    // answer 200. Paddle documents 200 as success and retries any other status, so 202 would redeliver a recorded conflict
    // for about 42 h. 503 is wrong too: the event is already durable, so a retry adds nothing. The operator resolves it.
    if (outcome) {
      return NextResponse.json(outcome.payload, { status: 200 });
    }
    return NextResponse.json({ ok: true });
  } catch (err) {
    // Another delivery of this event holds the idempotency lock and has not
    // persisted yet — never 200 here (the holder may still fail). 503 +
    // Retry-After makes the provider redeliver.
    if (err instanceof Error && err.name === "WebhookInFlightError") {
      await audit503({ ...auditContext(headers, body, endpointProvider), reason: "idempotency_lock_in_flight" }, deadlineAt);
      return NextResponse.json(
        { ok: false, error: "In flight — retry" },
        { status: 503, headers: retryAfterHeaders() },
      );
    }
    // The endpoint's rail did not verify this delivery. If it is switched off and the delivery is signed for it, the
    // delivery is a real sale for a rail we are not taking: record it for manual review rather than let it vanish. Unclaimed traffic falls
    // through to the generic 400 below and writes no row.
    if (err instanceof WebhookValidationError && (err as { senderVerified?: boolean }).senderVerified === false) {
      const offRail = switchedOffAdapters.find((a) => a.canHandleWebhook(headers, body));
      if (offRail) return refuseSwitchedOffDelivery(offRail, headers, body, bodyBuffer, deadlineAt);
    }
    // Ledger schema violations are permanent for the payload (e.g. sub-cent amounts):
    // a 500 would make Paddle/Polar retry forever. Terminal 400 halts the retry loop;
    // the raw event is quarantined durably (sha256 + provider + sale id — the raw body
    // itself is NOT stored: webhook bodies carry buyer PII and audit_log must not).
    if (err instanceof OrderSchemaError) {
      return terminalAck(headers, bodyBuffer, err.name, "Bad Request", endpointProvider, deadlineAt);
    }
    // Typed classification only. Message text is never inspected: a transient failure can mention
    // "validation failed" and must stay retryable (500), not become a terminal 400.
    const isValidationErr = err instanceof WebhookValidationError;
    // The use case attaches httpStatus to validation failures (e.g. 401 for a
    // bad/stale signature) — honor it when in the 4xx band; otherwise the
    // legacy 400/500 split stands.
    const rawStatus = (err as { httpStatus?: unknown } | null | undefined)?.httpStatus;
    // Honour the adapter's hint: 4xx is final; 5xx (missing secret = 500, email lookup failure = 503)
    // makes the provider RETRY — never flatten a server-side problem into a permanent 400.
    const httpStatus = typeof rawStatus === "number" && rawStatus >= 400 && rawStatus < 600 ? rawStatus : undefined;
    // httpStatus is a number or undefined here, so a validation error without an adapter hint maps to 400 and anything else to 500.
    const status = httpStatus ?? (isValidationErr ? 400 : 500);
    const error = status === 401 ? "Unauthorized" : status === 503 ? "Temporarily unavailable — retry" : status === 500 ? "Internal Server Error" : "Bad Request";
    if (status === 503) {
      // Error name only: messages can carry buyer data (e.g. an email lookup failure).
      await audit503({ ...auditContext(headers, body, endpointProvider), reason: err instanceof Error ? err.name : "unknown" }, deadlineAt);
    }
    // Post-authentication terminal 4xx (validation 400s, semantic 422s —
    // everything except a 401 unauthenticated reject) is final for this
    // payload: quarantine it so it lives somewhere besides the provider's
    // redelivery queue. NEVER quarantine unverified senders: a 401, or any
    // error marked senderVerified=false (e.g. no provider claimed the
    // signature headers) — unauthenticated traffic must not force service-role
    // audit_log inserts per request (external review PR #78). 503s are already
    // audited via auditBounded above.
    if (status < 500 && status !== 401 && (err as { senderVerified?: boolean }).senderVerified !== false) {
      const alreadyReported = (err as { alreadyReported?: boolean } | null | undefined)?.alreadyReported === true;
      const refund = err instanceof WebhookValidationError ? err.refund : undefined;
      if (refund && endpointProvider && !(await endDownloadLinks(endpointProvider, refund, deadlineAt))) {
        await audit503({ ...auditContext(headers, body, endpointProvider), reason: "link_revocation_failed" }, deadlineAt);
        return NextResponse.json({ ok: false, error: "Temporarily unavailable — retry" }, { status: 503, headers: retryAfterHeaders() });
      }
      return terminalAck(headers, bodyBuffer, err instanceof Error ? err.name : "unknown", error, endpointProvider, deadlineAt, alreadyReported);
    }
    // Every fault that is not quarantined is reported here, never only logged (terminalAck reports the quarantined rejects itself).
    // A booking refused at the engine seam is already reported there (BookingSwitchOffError.alreadyReported): not reported again here.
    // Unauthenticated rejects (401 / senderVerified=false) share the per-process dedupe helper so public traffic cannot flood Sentry.
    if ((err as { alreadyReported?: boolean } | null | undefined)?.alreadyReported !== true) {
      const isUnauth = status === 401 || (err as { senderVerified?: boolean }).senderVerified === false;
      if (isUnauth && !claimUnknownRouteReport(`unauth:${endpointProvider ?? "unknown"}:${status}`, GLOBAL.payments.unknown_route_sentry_max_tags)) {
        console.warn(`[${WEBHOOK_GENERIC_AREA}] unauthenticated reject (${status}, Sentry deduped/capped in this process)`);
      } else {
        reportPaymentFault(withheldMessageFault(err, status), {
          area: WEBHOOK_GENERIC_AREA,
          level: status >= 500 ? "error" : "warning",
          tags: { path: status >= 500 ? "server_fault" : "unquarantined_reject", status: String(status) },
        });
      }
    }
    return NextResponse.json({ ok: false, error }, { status, headers: status === 503 ? retryAfterHeaders() : undefined });
  }
}

/** Ends the buyer's download link after a verified refund, before the notice is acknowledged. False means it could not be ended, so
 *  the caller answers 503 and the provider sends the notice again: a 200 here would leave a refunded buyer with a working link. */
async function endDownloadLinks(provider: string, refund: Omit<RefundNotice, "providerName">, deadlineAt: number): Promise<boolean> {
  try {
    const result = await revokeDownloadLinks({ providerName: provider, ...refund }, requestSignal(deadlineAt));
    console.log(`[webhook.refund] download link of sale ${refund.saleId}: ${result}`);
    return true;
  } catch (err) {
    reportPaymentFault(err, { area: "webhook.refund", level: "error", tags: { path: "link_revocation_failed", provider } });
    return false;
  }
}

/** The refunds in a verified delivery that end a download link on a switched-off rail: settled ones whose amount the adapter
 *  could check. An unsettled refund, or one the adapter marks amountUnverifiable, is left for manual review, as on the main path. */
function settledRefundNotices(events: readonly BillingEvent[]): Array<Omit<RefundNotice, "providerName">> {
  const notices: Array<Omit<RefundNotice, "providerName">> = [];
  for (const event of events) {
    if (event.eventType !== "refund_issued") continue;
    const refund = event as RefundIssuedEvent;
    if (refund.settled === false || refund.amountUnverifiable === true) continue;
    const refunded = refundedAmount(refund);
    notices.push({ saleId: refund.saleId, ...(refund.refundId ? { refundId: refund.refundId } : {}), ...(refunded !== undefined ? { refunded } : {}) });
  }
  return notices;
}

/** The refunded amount in major units. With no amount, the adapter has already refused a partial refund (payments.port.ts,
 *  RefundIssuedEvent), so the refund is a full reversal. An amount in a currency with no known minor unit is judged unverified. */
function refundedAmount(refund: RefundIssuedEvent): RefundedAmount | undefined {
  if (refund.totalCents === undefined) return "full";
  const currency = refund.currency?.toUpperCase();
  const minor = currency ? currencyMinorUnits(currency) : undefined;
  if (currency === undefined || minor === undefined) return undefined;
  return { amount: refund.totalCents / 10 ** minor, currency };
}

/** A signed delivery for a switched-off rail. The rail's own verifier must verify it first. A verified delivery is
 *  recorded (WEBHOOK_PROVIDER_SWITCHED_OFF, shown in the admin queue) and then answered with a terminal 400, so the
 *  provider stops retrying a rail we are not taking. If that record cannot be written, the delivery is the only
 *  trace of a real sale, so the answer is a 503 with Retry-After and the provider redelivers. An unverified
 *  delivery gets a 400 and writes no row. A verifier that throws is logged and answered 503 (retry), never a 400. */
async function refuseSwitchedOffDelivery(
  rail: WebhookAdapters[number],
  headers: Record<string, string | string[] | undefined>,
  body: string,
  bodyBuffer: Buffer,
  deadlineAt: number,
): Promise<NextResponse> {
  const unavailable = () => NextResponse.json({ ok: false, error: "Temporarily unavailable — retry" }, { status: 503, headers: retryAfterHeaders() });
  // The verifier's status decides the answer. 401 (bad signature or stale timestamp) and anything unclassified are
  // unverified: a 400 and no row. A 5xx is a server-side fault (missing secret, internal error): retry, never a
  // terminal 400. A 400 is signed but malformed: it is recorded like any verified delivery, then refused.
  const outcome = await rail.parseAndValidateWebhook(headers, body).then(
    (r) => ({ ok: true as const, r }),
    (err: unknown) => {
      reportPaymentFault(err, { area: WEBHOOK_SWITCHED_OFF_AREA, level: "error", tags: { path: "verifier_threw", provider: rail.providerName } });
      return { ok: false as const };
    },
  );
  if (!outcome.ok) return unavailable();
  const result = outcome.r;
  // The answer the adapter gives a verified, refused delivery: 400 for a malformed one, 422 for a validly signed money event
  // it does not map (Creem refund/dispute). Both are audited before the answer goes out, so the answer never drops the row.
  let refusalStatus: 400 | 422 = 400;
  if (!result.isValid) {
    if (result.httpStatus !== undefined && result.httpStatus >= 500) {
      if (!result.reported) {
        reportPaymentFault(new Error(`switched-off rail ${rail.providerName} verifier server fault (httpStatus=${result.httpStatus}); retrying, nothing recorded`), {
          area: WEBHOOK_SWITCHED_OFF_AREA,
          level: "error",
          tags: { path: "verifier_server_fault", provider: rail.providerName },
        });
      }
      return unavailable();
    }
    // A refund on a rail that is now switched off still ends the link of the sale it refunds.
    if (result.refund && !(await endDownloadLinks(rail.providerName, result.refund, deadlineAt))) {
      await audit503({ ...auditContext(headers, body, rail.providerName), reason: "link_revocation_failed" }, deadlineAt);
      return unavailable();
    }
    if (result.httpStatus === 422) refusalStatus = 422;
    else if (result.httpStatus !== 400) {
      // Unverified (bad signature, stale timestamp, unclassified). No adapter reports its 401s (Whop logs them, Paddle, Polar and
      // Creem return them silently), so this report is the only signal for this path. It goes
      // through the same per-process dedupe as the main path, so public traffic cannot flood Sentry (cubic P2, PR 175).
      const status = String(result.httpStatus ?? "unknown");
      if (claimUnknownRouteReport(`unauth:switched_off:${rail.providerName}:${status}`, GLOBAL.payments.unknown_route_sentry_max_tags)) {
        reportPaymentFault(new Error(`switched-off rail ${rail.providerName} refused an unverified delivery (httpStatus=${status}); nothing recorded`), {
          area: WEBHOOK_SWITCHED_OFF_AREA,
          level: "warning",
          tags: { path: "unverified_reject", provider: rail.providerName, status },
        });
      } else {
        console.warn(`[${WEBHOOK_SWITCHED_OFF_AREA}] unverified delivery on ${rail.providerName} (${status}, Sentry deduped/capped in this process)`);
      }
      return NextResponse.json({ ok: false, error: "Bad Request" }, { status: 400 });
    }
  }
  // A verified, settled refund on a switched-off rail also ends the link of the sale it refunds (ultrareview finding 7, PR 206).
  // Before this, only a refund the adapter refused (the branch above) did; a valid one was recorded for review and left the link working.
  if (result.isValid) {
    for (const notice of settledRefundNotices([result.event, ...(result.followingEvents ?? [])])) {
      if (!(await endDownloadLinks(rail.providerName, notice, deadlineAt))) {
        await audit503({ ...auditContext(headers, body, rail.providerName), reason: "link_revocation_failed" }, deadlineAt);
        return unavailable();
      }
    }
  }
  const payloadSha256 = createHash("sha256").update(bodyBuffer).digest("hex");
  const recorded = await auditTerminalBounded(headers, bodyBuffer, "provider_switched_off", "WEBHOOK_PROVIDER_SWITCHED_OFF", rail.providerName, `WEBHOOK_PROVIDER_SWITCHED_OFF:${rail.providerName}:${payloadSha256}`);
  if (!recorded) return unavailable();
  // Recorded for manual review, so this is a terminal refusal: answer 2xx (spec D4), or the provider retries it.
  // An adapter that reported its own refusal has already sent this delivery's one event.
  if (result.isValid || !result.reported) {
    reportPaymentFault(new Error(`switched-off delivery recorded for review: ${rail.providerName}`), {
      area: "webhook.switched_off",
      level: "warning",
      tags: { path: "provider_switched_off", provider: rail.providerName },
    });
  }
  return NextResponse.json({ ok: false, error: refusalStatus === 422 ? "Unprocessable Entity" : "Bad Request", recorded: true }, { status: 200 });
}

/** A verified terminal reject (spec D4 in docs/specs/whop-webhook-connector.md). Every rail retries a non-2xx answer, so a
 *  4xx here would start a retry chain. The reject is therefore recorded first (audit row keyed by the payload sha256 of the
 *  RAW BYTES: buyer PII is never stored, and distinct invalid-UTF-8 payloads do not collapse to one digest). Only once the
 *  row is durable is the answer 2xx. If the row cannot be written, the delivery is the only trace of it, so the answer is
 *  503 with Retry-After and the provider redelivers. Every terminal reject is reported to Sentry, never silent. */
async function terminalAck(
  headers: Record<string, string | string[] | undefined>,
  bodyBuffer: Buffer,
  reason: string,
  error: string,
  endpointProvider: string | undefined,
  deadlineAt: number,
  alreadyReported = false,
): Promise<NextResponse> {
  const payloadSha256 = createHash("sha256").update(bodyBuffer).digest("hex");
  const recorded = await auditTerminalBounded(
    headers,
    bodyBuffer,
    reason,
    "WEBHOOK_TERMINAL_REJECT",
    endpointProvider,
    `WEBHOOK_TERMINAL_REJECT:${endpointProvider ?? "unknown"}:${payloadSha256}`,
  );
  if (!recorded) {
    await audit503({ ...auditContext(headers, bodyBuffer.toString("utf8"), endpointProvider), reason: "terminal_reject_unrecorded" }, deadlineAt);
    return NextResponse.json({ ok: false, error: "Temporarily unavailable — retry" }, { status: 503, headers: retryAfterHeaders() });
  }
  // A refusal already reported where it was decided is recorded here but not reported again: one refusal, one Sentry event.
  if (!alreadyReported) {
    reportPaymentFault(new Error(`verified terminal reject recorded: ${reason}`), {
      area: "webhook.terminal_reject",
      level: "warning",
      tags: { path: "terminal_reject", provider: endpointProvider ?? "unknown" },
    });
  }
  return NextResponse.json({ ok: false, error, recorded: true }, { status: 200 });
}

/** Same bounded write as the quarantine, but reports whether the audit row was actually written. A switched-off
 *  delivery whose row is not written is the only durable trace of a real sale, so the caller must not tell the
 *  provider to stop retrying. A timeout or a write failure returns false. */
function auditTerminalBounded(
  headers: Record<string, string | string[] | undefined>,
  bodyBuffer: Buffer,
  reason: string,
  event: TerminalAuditEvent,
  provider: string | undefined,
  idempotencyKey?: string,
): Promise<boolean> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => { controller.abort(); resolve(false); }, GLOBAL.payments.http_timeout_ms);
  });
  return Promise.race([writeTerminalAudit(headers, bodyBuffer, reason, controller.signal, event, provider, idempotencyKey), timeout]).finally(() => clearTimeout(timer));
}

/** Writes one terminal audit row. Resolves true only when the row was written. Never throws. */
async function writeTerminalAudit(
  headers: Record<string, string | string[] | undefined>,
  bodyBuffer: Buffer,
  reason: string,
  signal: AbortSignal,
  event: TerminalAuditEvent,
  provider: string | undefined,
  idempotencyKey?: string,
): Promise<boolean> {
  try {
    const url = process.env.SUPABASE_URL;
    const key = process.env.SUPABASE_SECRET_KEY;
    if (!url || !key) {
      reportPaymentFault(new Error(`audit skipped: SUPABASE_URL or SUPABASE_SECRET_KEY unset (event=${event} reason=${reason})`), {
        area: WEBHOOK_AUDIT_AREA,
        tags: { path: "terminal_audit_env_unset", event },
      });
      return false;
    }
    const { createClient } = await import("@supabase/supabase-js");
    const supabase = createClient(url, key);
    const row = {
      event,
      details: { ...auditContext(headers, bodyBuffer.toString("utf8"), provider), reason, payload_sha256: createHash("sha256").update(bodyBuffer).digest("hex") },
    };
    // A keyed row is written with ON CONFLICT DO NOTHING (same pattern as the manual-review refund flag), so a retry
    // after a timeout that still committed does not duplicate the record. The audit row is append-only: no UPDATE.
    const { error } = idempotencyKey
      ? await supabase.from("audit_log").upsert({ ...row, idempotency_key: idempotencyKey }, { onConflict: "idempotency_key", ignoreDuplicates: true }).abortSignal(signal)
      : await supabase.from("audit_log").insert(row).abortSignal(signal);
    if (error) {
      reportPaymentFault(new Error(`${event} audit insert failed: ${error.message}`), { area: WEBHOOK_AUDIT_AREA, tags: { path: "terminal_audit_insert_failed", event } });
      return false;
    }
    return true;
  } catch (err) {
    reportPaymentFault(err, { area: WEBHOOK_AUDIT_AREA, tags: { path: "terminal_audit_exception", event } });
    return false;
  }
}

/** Best-effort terminal-reject audit. Never throws, and its outcome is not reported to the provider. */
export async function insertTerminalRejectAudit(
  headers: Record<string, string | string[] | undefined>,
  bodyBuffer: Buffer,
  reason: string,
  signal: AbortSignal,
  event: TerminalAuditEvent = "WEBHOOK_TERMINAL_REJECT",
  provider?: string,
): Promise<void> {
  await writeTerminalAudit(headers, bodyBuffer, reason, signal, event, provider);
}

/** Every 503 tells the provider when to redeliver (value from the settings registry). */
function retryAfterHeaders(): Record<string, string> {
  return { "Retry-After": String(GLOBAL.payments.retry_after_seconds) };
}

/** Best-effort provider/sale for audit context — parsed defensively; a
 *  malformed body must never break the 503 response itself. */
// The provider is the endpoint's own provider (ADR 0069). It is never guessed from header names: Whop and the other
// Standard Webhooks rail share `webhook-signature`, so a header guess mislabels the row.
function auditContext(
  _headers: Record<string, string | string[] | undefined>,
  body: string,
  provider: string | undefined,
): AuditContext {
  try {
    const parsed = JSON.parse(body) as {
      type?: unknown;
      event_type?: unknown;
      data?: { id?: unknown; transaction_id?: unknown; payment_id?: unknown; order_id?: unknown; payment?: { id?: unknown } | null };
    };
    const id = (value: unknown): string | undefined => {
      if (typeof value !== "string") return undefined;
      const trimmed = value.trim();
      return trimmed !== "" ? trimmed.slice(0, 128) : undefined;
    };
    const data = parsed?.data;
    const ownId = id(data?.id);
    // A refund notice has its own id and names the payment it refunds. The person reversing the sale needs the payment, so that
    // is the sale id: Paddle sends transaction_id, Whop payment_id or, in the older shape, a nested payment, and Polar order_id.
    // A refund that names no payment gets no sale id, so its own id is never mistaken for one.
    const paymentId = id(data?.transaction_id) ?? id(data?.payment_id) ?? id(data?.payment?.id) ?? id(data?.order_id);
    const eventName = id(parsed?.type) ?? id(parsed?.event_type) ?? "";
    const isRefund = /(?:^|[._-])(?:refund(?:ed)?|adjustment|dispute|return)(?:\.[a-z0-9_.]+)?$/i.test(eventName);
    return isRefund ? { provider, sale_id: paymentId, refund_id: ownId } : { provider, sale_id: paymentId ?? ownId };
  } catch {
    return { provider };
  }
}
