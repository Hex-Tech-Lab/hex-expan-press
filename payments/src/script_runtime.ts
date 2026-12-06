// script_runtime.ts — runs a one-shot payments script so that a failure is never silent (CLAUDE rule 11).
// Every script that imports payments/src wraps its main in runScript. A thrown error, or an invalid settings value
// reported by the registry, sets exit code 1 and writes the reason to stderr, so cron and CI see the failure.
// A missing settings file is reported but does not fail the script: production runs with no file.
// Sentry: in the web app the registry's warnings reach Sentry through the app's own init. A script has no Sentry
// client, so its failures are reported through the exit code and stderr (the recommended option for one-shot jobs).
import { registryInvalidFaults } from "./settings_registry";

/** `errorExitCode` keeps a script's documented code for "could not run" (stuck_report and usage_watch use 2). */
export async function runScript(main: () => unknown, options: { errorExitCode?: number } = {}): Promise<void> {
  try {
    await main();
  } catch (err) {
    console.error("[script] failed:", err instanceof Error ? (err.stack ?? err.message) : err);
    process.exitCode = options.errorExitCode ?? 1;
    return;
  }
  const faults = registryInvalidFaults();
  if (faults.length > 0) {
    console.error(`[script] exit 1: ${faults.length} invalid settings value(s): ${faults.join("; ")}`);
    process.exitCode = 1;
  }
}
