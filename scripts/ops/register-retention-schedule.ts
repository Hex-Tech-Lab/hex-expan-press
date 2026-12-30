/**
 * Registers the buyer-data retention purge as an Upstash QStash schedule. How it works and its exit codes: qstash_schedule.ts.
 *
 * Dry run by default. --apply creates the schedule when it is missing and sends one test delivery, also when the schedule already
 * matches, so a failed test can be repeated. It also needs --origin <site origin>, so the purge cannot be registered for another
 * site than the one meant. Needs QSTASH_TOKEN in the environment (never printed).
 * The settings registry reads the environment when it is imported, so Node loads the file. A value already set in the shell wins over it.
 * Usage: node --env-file=.env --import tsx scripts/ops/register-retention-schedule.ts [--apply --origin <https://site>]
 */
import { GLOBAL, retentionPurgeUrl } from "../../payments/src/settings_registry.ts";
import { registerSchedule, runScheduleCli, type JobSchedule } from "./qstash_schedule.ts";
import { isDirectRun } from "./stuck_report.ts";

const NAME = "register-retention-schedule";

const schedule = (): JobSchedule => ({
  scheduleId: GLOBAL.retention.purge_schedule_id,
  sandboxScheduleId: GLOBAL.retention.purge_schedule_id_sandbox,
  destination: retentionPurgeUrl(),
  cron: GLOBAL.retention.purge_cron,
  qstashUrl: GLOBAL.retention.qstash_url,
});

export const registerRetentionSchedule = (token: string | undefined, applyTo?: string): Promise<0 | 1 | 2> => registerSchedule(schedule, NAME, token, applyTo);

/** Returns the exit code. */
export const runCli = (argv: readonly string[]): Promise<0 | 1 | 2> => runScheduleCli(NAME, schedule, argv);

if (isDirectRun(process.argv[1], import.meta.url)) process.exitCode = await runCli(process.argv.slice(2));
