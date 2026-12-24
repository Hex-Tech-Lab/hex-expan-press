/**
 * fault_reporter.ts: the shared reporter that writes a fault to the console and sends it to Sentry.
 *
 * Every call to reportPaymentFault writes a console line and runs Sentry.captureException with the area as a tag, so the
 * reported call sites do not fail silently. This module lives in src/infrastructure so both sides can use it: the B2C payments
 * code reaches it through payments/src/fault_reporter.ts (a re-export), and the B2B e-sign code imports it directly, so the
 * B2B side never imports payments/ for fault reporting (ADR 0072, B2B/B2C separation).
 *
 * Sentry reaches a client only when the host runtime initialises the SDK (web/sentry.server.config.ts). Without init the
 * call is a no-op and the console line is the only trace. This function never throws.
 *
 * Coverage, stated precisely: a call site that calls reportPaymentFault is reported to Sentry. Four degraded-routing console lines in
 * src/infrastructure/matrix_router/matrix_router.ts (the routing state read, the counter increment, the first-rail fallback and
 * the state save) write to the console only and do not call this function. That is plan item W1-13.
 */
import * as Sentry from "@sentry/node";

export interface PaymentFaultContext {
  area: string;
  level?: "error" | "warning";
  tags?: Record<string, string>;
  extra?: Record<string, unknown>;
}

const nameOf = (failure: unknown): string => (failure instanceof Error ? failure.name : "unknown error");

/** The console and Sentry are tried apart, so one that fails never costs the other its copy of the fault. */
export function reportPaymentFault(err: unknown, context: PaymentFaultContext): void {
  const level = context.level ?? "error";
  attempt(context.area, () => {
    const name = err instanceof Error ? err.name : "non-Error";
    const message = err instanceof Error ? err.message : String(err);
    const line = `[${context.area}] ${name}: ${message}`;
    if (level === "warning") {
      console.warn(line);
    } else {
      console.error(line);
    }
  });
  attempt(context.area, () => {
    Sentry.captureException(err, {
      level,
      // area goes last, so a caller tag named "area" cannot relabel the event (cubic P3, PR 170).
      tags: { ...context.tags, area: context.area },
      extra: context.extra,
    });
  });
}

/** Runs one half of a report. The reporter must not throw: its own failure is logged by name and sent to Sentry, so it is never silent. */
function attempt(area: string, send: () => void): void {
  try {
    send();
  } catch (reportErr) {
    const asError = reportErr instanceof Error ? reportErr : new Error(String(reportErr));
    lastTrace(() => {
      console.error("[fault_reporter] failed to report a payment fault", nameOf(reportErr));
    });
    try {
      Sentry.captureException(asError, {
        level: "error",
        tags: { area: "fault_reporter", original_area: area },
      });
    } catch (sentryErr) {
      // Sentry failed too. The console line above is the last trace, so this path still does not throw.
      lastTrace(() => {
        console.error("[fault_reporter] Sentry also failed to capture the reporter failure", nameOf(sentryErr));
      });
    }
  }
}

/** Runs a last console line. The console itself may be what failed, and a caller on the payment path must still get its answer, so a
 *  console that throws here is given up on. */
function lastTrace(write: () => void): void {
  try {
    write();
  } catch {
    // No channel is left: the console and, on the second call, Sentry have both failed.
  }
}
