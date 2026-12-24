/**
 * Registers the buyer-data retention purge as an Upstash QStash schedule. Idempotent: a schedule with the fixed id is
 * left as it is, and a difference from the settings registry is reported, never overwritten.
 *
 * Exit codes: 0 = created, already registered as the settings say, or a dry run; 1 = failed; 2 = registered but different, or paused.
 * Dry run by default. Pass --apply to create the schedule and send one test delivery. Needs QSTASH_TOKEN in the environment (never printed).
 * The settings registry reads the environment when it is imported, so Node loads the file. A value already set in the shell wins over it.
 * Usage: node --env-file=.env --import tsx scripts/ops/register-retention-schedule.ts [--apply]
 */
import { Client } from "@upstash/qstash";
import { GLOBAL, retentionPurgeUrl } from "../../payments/src/settings_registry.ts";
import { isDirectRun } from "./stuck_report.ts";

/** Prints what it finds or does and returns the exit code. Only the error's name is printed: its message could repeat the token. */
export async function registerRetentionSchedule(token: string | undefined, apply: boolean): Promise<0 | 1 | 2> {
  try {
    return await register(token, apply);
  } catch (err) {
    console.error("register-retention-schedule failed:", err instanceof Error ? err.name : "unknown");
    return 1;
  }
}

async function register(token: string | undefined, apply: boolean): Promise<0 | 1 | 2> {
  if (!token) {
    console.error("register-retention-schedule: QSTASH_TOKEN is not set. Nothing was registered.");
    return 1;
  }
  const scheduleId = GLOBAL.retention.purge_schedule_id;
  const destination = retentionPurgeUrl();
  const cron = GLOBAL.retention.purge_cron;
  const client = new Client({ token, devMode: false });

  const existing = (await client.schedules.list()).find((s) => s.scheduleId === scheduleId);
  if (existing) {
    const matches = existing.destination === destination && existing.cron === cron && existing.method.toUpperCase() === "POST" && !existing.isPaused;
    console.log(`register-retention-schedule: ${scheduleId} already exists (${matches ? "matches the registry" : "DIFFERS from the registry, or is paused; left unchanged"}).`);
    return matches ? 0 : 2;
  }
  if (!apply) {
    console.log(`register-retention-schedule: dry run. Would create ${scheduleId}: cron "${cron}" -> ${destination}. Pass --apply to create it.`);
    return 0;
  }
  await client.schedules.create({ destination, cron, scheduleId });
  console.log(`register-retention-schedule: created ${scheduleId}: cron "${cron}" -> ${destination}.`);
  // One real delivery now, so a wrong key or address shows today and not at the first scheduled run. The purge is safe to repeat.
  const { messageId } = await client.publishJSON({ url: destination, body: {} });
  console.log(`register-retention-schedule: test delivery ${messageId} sent. Check that QStash shows it delivered (200 OK).`);
  return 0;
}

if (isDirectRun(process.argv[1], import.meta.url)) {
  process.exitCode = await registerRetentionSchedule(process.env.QSTASH_TOKEN, process.argv.includes("--apply"));
}
