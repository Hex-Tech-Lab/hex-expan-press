/**
 * Registers the daily check for signed agreements without a consent (web/app/api/esign/reconcile, ADR 0115 step 5) as an Upstash QStash
 * schedule. How it works and its exit codes: qstash_schedule.ts.
 *
 * Dry run by default. --apply creates the schedule when it is missing and sends one test delivery. It also needs --origin <site origin>,
 * so the check cannot be registered for another site than the one meant. Needs QSTASH_TOKEN (never printed) and NEXT_PUBLIC_SITE_ORIGIN
 * in the environment. Usage: node --env-file=.env --import tsx scripts/ops/register-esign-reconcile-schedule.ts [--apply --origin <https://site>]
 */
import { ESIGN_CONFIG, esignJobUrl } from "../../src/config/esign.ts";
import { runScheduleCli, type JobSchedule } from "./qstash_schedule.ts";
import { isDirectRun } from "./stuck_report.ts";

const NAME = "register-esign-reconcile-schedule";

const schedule = (): JobSchedule => ({
  scheduleId: ESIGN_CONFIG.reconcile_schedule_id,
  sandboxScheduleId: ESIGN_CONFIG.reconcile_schedule_id_sandbox,
  destination: esignJobUrl("reconcile"),
  cron: ESIGN_CONFIG.reconcile_cron,
  qstashUrl: ESIGN_CONFIG.qstash_url,
});

/** Returns the exit code. */
export const runCli = (argv: readonly string[]): Promise<0 | 1 | 2> => runScheduleCli(NAME, schedule, argv);

if (isDirectRun(process.argv[1], import.meta.url)) process.exitCode = await runCli(process.argv.slice(2));
