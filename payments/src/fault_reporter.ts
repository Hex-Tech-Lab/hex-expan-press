/**
 * fault_reporter.ts: the one place payment faults are written to the console and sent to Sentry.
 *
 * Every payment fault goes through reportPaymentFault so nothing fails silently: the console line is always
 * written, and Sentry.captureException runs with the area as a tag. Sentry reaches a client only when the host runtime
 * initialises the SDK (web/sentry.server.config.ts); without init the call is a no-op and the console line is the only
 * trace. This function never throws.
 */
import * as Sentry from "@sentry/node";

export interface PaymentFaultContext {
  area: string;
  level?: "error" | "warning";
  tags?: Record<string, string>;
  extra?: Record<string, unknown>;
}

export function reportPaymentFault(err: unknown, context: PaymentFaultContext): void {
  const level = context.level ?? "error";
  try {
    const name = err instanceof Error ? err.name : "non-Error";
    const message = err instanceof Error ? err.message : String(err);
    const line = `[${context.area}] ${name}: ${message}`;
    if (level === "warning") {
      console.warn(line);
    } else {
      console.error(line);
    }
    Sentry.captureException(err, {
      level,
      tags: { area: context.area, ...context.tags },
      extra: context.extra,
    });
  } catch (reportErr) {
    // The reporter must not throw. Its own failure is logged by name and sent to Sentry, so it is never silent.
    const reporterFailure = reportErr instanceof Error ? reportErr.name : "unknown error";
    const asError = reportErr instanceof Error ? reportErr : new Error(String(reportErr));
    console.error("[fault_reporter] failed to report a payment fault", reporterFailure);
    try {
      Sentry.captureException(asError, {
        level: "error",
        tags: { area: "fault_reporter" },
      });
    } catch {
      // Sentry failed too. The console line above is the last trace, so this path still does not throw.
      console.error("[fault_reporter] Sentry also failed to capture the reporter failure", reporterFailure);
    }
  }
}
