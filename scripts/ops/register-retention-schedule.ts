/**
 * Registers the buyer-data retention purge as an Upstash QStash schedule. When a schedule with the fixed id exists, this script
 * leaves it as it is and reports a difference from the settings registry. QStash itself treats create with an existing id as an
 * update, and two runs at the same moment are not guarded against each other: run it once at a time.
 *
 * Exit codes: 0 = created, already registered as the settings say, or a dry run; 1 = failed or refused; 2 = registered but different, or paused.
 * Dry run by default. --apply creates the schedule when it is missing and sends one test delivery, also when the schedule already
 * matches, so a failed test can be repeated. It also needs --origin <site origin>, so the purge cannot be registered for another
 * site than the one meant. Needs QSTASH_TOKEN in the environment (never printed).
 * The settings registry reads the environment when it is imported, so Node loads the file. A value already set in the shell wins over it.
 * Usage: node --env-file=.env --import tsx scripts/ops/register-retention-schedule.ts [--apply --origin <https://site>]
 */
import { parseArgs } from "node:util";
import { Client } from "@upstash/qstash";
import { GLOBAL, retentionPurgeUrl } from "../../payments/src/settings_registry.ts";
import { isDirectRun } from "./stuck_report.ts";

/** Prints what it finds or does and returns the exit code. A dry run names no origin; with one, the changes are applied. Only the error's name is printed: its message could repeat the token. */
export async function registerRetentionSchedule(token: string | undefined, applyTo?: string): Promise<0 | 1 | 2> {
  try {
    return await register(token, applyTo);
  } catch (err) {
    console.error("register-retention-schedule failed:", err instanceof Error ? err.name : "unknown");
    return 1;
  }
}

async function register(token: string | undefined, applyTo: string | undefined): Promise<0 | 1 | 2> {
  if (!token) {
    console.error("register-retention-schedule: QSTASH_TOKEN is not set. Nothing was registered.");
    return 1;
  }
  const apply = applyTo !== undefined;
  if (apply && applyTo !== GLOBAL.delivery.download_origin) {
    console.error(`register-retention-schedule: --origin ${applyTo} is not the configured site ${GLOBAL.delivery.download_origin}. Nothing was registered.`);
    return 1;
  }
  const scheduleId = GLOBAL.retention.purge_schedule_id;
  const destination = retentionPurgeUrl();
  const cron = GLOBAL.retention.purge_cron;
  const client = new Client({ token, baseUrl: GLOBAL.retention.qstash_url, devMode: false });

  const existing = (await client.schedules.list()).find((s) => s.scheduleId === scheduleId);
  if (existing) {
    const matches = existing.destination === destination && existing.cron === cron && existing.method.toUpperCase() === "POST" && !existing.isPaused;
    console.log(`register-retention-schedule: ${scheduleId} already exists (${matches ? "matches the registry" : "DIFFERS from the registry, or is paused; left unchanged"}).`);
    if (!matches) return 2;
    if (!apply) return 0;
  } else if (!apply) {
    console.log(`register-retention-schedule: dry run. Would create ${scheduleId}: cron "${cron}" -> ${destination}. Pass --apply --origin ${GLOBAL.delivery.download_origin} to create it.`);
    return 0;
  } else {
    await client.schedules.create({ destination, cron, scheduleId });
    console.log(`register-retention-schedule: created ${scheduleId}: cron "${cron}" -> ${destination}.`);
  }
  // One real delivery now, so a wrong key or address shows today and not at the first scheduled run. The purge is safe to repeat.
  const { messageId } = await client.publishJSON({ url: destination, body: {} });
  console.log(`register-retention-schedule: test delivery ${messageId} sent. Check that QStash shows it delivered (200 OK).`);
  return 0;
}

/** The origin to apply to, undefined for a dry run. Throws on anything but the two documented forms. */
export function parseApplyOrigin(argv: readonly string[]): string | undefined {
  const { values } = parseArgs({ args: [...argv], options: { apply: { type: "boolean" }, origin: { type: "string" } } });
  if (Boolean(values.apply) !== Boolean(values.origin)) throw new Error("--apply and --origin <https://site> go together");
  return values.origin;
}

/** Returns the exit code. */
export async function runCli(argv: readonly string[]): Promise<0 | 1 | 2> {
  let applyTo: string | undefined;
  try {
    applyTo = parseApplyOrigin(argv);
  } catch (err) {
    console.error(`register-retention-schedule: ${err instanceof Error ? err.message : "wrong arguments"}. Nothing was registered.`);
    return 1;
  }
  return registerRetentionSchedule(process.env.QSTASH_TOKEN, applyTo);
}

if (isDirectRun(process.argv[1], import.meta.url)) process.exitCode = await runCli(process.argv.slice(2));
