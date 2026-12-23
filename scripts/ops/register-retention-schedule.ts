/**
 * Registers the buyer-data retention purge as an Upstash QStash schedule. Idempotent: a schedule with the fixed id is
 * left as it is, and a difference from the settings registry is reported, never overwritten.
 *
 * Dry run by default. Pass --apply to create the schedule. Needs QSTASH_TOKEN in the environment (never printed).
 * Usage: pnpm exec tsx scripts/ops/register-retention-schedule.ts [--apply]
 */
import { Client } from "@upstash/qstash";
import { GLOBAL } from "../../payments/src/settings_registry.ts";

const SCHEDULE_ID = GLOBAL.retention.purge_schedule_id;

async function main(): Promise<void> {
  const token = process.env.QSTASH_TOKEN;
  if (!token) {
    console.error("register-retention-schedule: QSTASH_TOKEN is not set. Nothing was registered.");
    process.exitCode = 1;
    return;
  }
  const destination = `${GLOBAL.delivery.download_origin}${GLOBAL.retention.purge_path}`;
  const cron = GLOBAL.retention.purge_cron;
  const client = new Client({ token });

  const existing = (await client.schedules.list()).find((s) => s.scheduleId === SCHEDULE_ID);
  if (existing) {
    const matches = existing.destination === destination && existing.cron === cron;
    console.log(`register-retention-schedule: ${SCHEDULE_ID} already exists (${matches ? "matches the registry" : "DIFFERS from the registry; left unchanged"}).`);
    if (!matches) process.exitCode = 2;
    return;
  }
  if (!process.argv.includes("--apply")) {
    console.log(`register-retention-schedule: dry run. Would create ${SCHEDULE_ID}: cron "${cron}" -> ${destination}. Pass --apply to create it.`);
    return;
  }
  await client.schedules.create({ destination, cron, scheduleId: SCHEDULE_ID });
  console.log(`register-retention-schedule: created ${SCHEDULE_ID}: cron "${cron}" -> ${destination}.`);
}

main().catch((err: unknown) => {
  console.error("register-retention-schedule failed:", err instanceof Error ? err.name : "unknown");
  process.exitCode = 1;
});
