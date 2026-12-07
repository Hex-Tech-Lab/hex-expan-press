// Reports a failing CLI script to Sentry (CLAUDE rule 11: nothing fails silently).
// Uses the official Sentry Node SDK. The DSN comes from the SCRIPT_SENTRY_DSN environment variable and is never logged.
// Without a DSN the helper writes a loud stderr line instead of reporting, so a missing key is visible, not silent.
import * as Sentry from "@sentry/node";
import { DEFAULT_GLOBAL, GLOBAL, SCRIPT_SENTRY_LIMITS } from "../payments/src/settings_registry.ts";

const DSN_ENV = "SCRIPT_SENTRY_DSN";

let initialised = false;

/** The flush budget in ms. The registry validates it already; a non-positive or non-finite value still never reaches Sentry.flush. */
function flushTimeoutMs(): number {
  const ms = GLOBAL.script_sentry.flush_timeout_ms;
  const { min, max } = SCRIPT_SENTRY_LIMITS.flush_timeout_ms;
  return Number.isInteger(ms) && ms >= min && ms <= max ? ms : DEFAULT_GLOBAL.script_sentry.flush_timeout_ms;
}

/** Sends one script failure to Sentry, tagged with the script name, then waits (bounded) for it to leave the process. */
export async function reportScriptFailure(error: unknown, scriptName: string): Promise<void> {
  const dsn = process.env[DSN_ENV]?.trim();
  if (!dsn) {
    console.error(`[sentry] ${DSN_ENV} not set; failure not reported to Sentry: ${scriptName}`);
    return;
  }
  if (!initialised) {
    Sentry.init({ dsn });
    initialised = true;
  }
  Sentry.captureException(error, { tags: { script: scriptName } });
  const timeoutMs = flushTimeoutMs();
  const flushed = await Sentry.flush(timeoutMs);
  if (!flushed) {
    console.error(`[sentry] flush did not complete within ${timeoutMs} ms: ${scriptName}`);
  }
}
