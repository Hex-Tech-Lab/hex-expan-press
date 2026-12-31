/**
 * Registers an Upstash QStash schedule that calls one of this site's own job addresses once per run. When a schedule with the fixed id
 * exists, it is left as it is and a difference from the settings is reported. QStash itself treats create with an existing id as an
 * update, and two runs at the same moment are not guarded against each other: run it once at a time.
 *
 * Exit codes: 0 = created, already registered as the settings say, or a dry run; 1 = failed or refused; 2 = registered but different, or paused.
 */
import { parseArgs } from "node:util";
import { Client } from "@upstash/qstash";
import { LIVE_SITE_HOST } from "../../src/config/site.ts";

export interface JobSchedule {
  /** The name on the live site. Every other site gets it with "-test" at the end. */
  scheduleId: string;
  destination: string;
  cron: string;
  /** Hosted QStash address. The token is sent here. */
  qstashUrl: string;
}

/** Prints what it finds or does and returns the exit code. A dry run names no origin; with one, the changes are applied. Only the error's name is printed: its message could repeat the token. */
export async function registerSchedule(schedule: () => JobSchedule, name: string, token: string | undefined, applyTo?: string): Promise<0 | 1 | 2> {
  let settings: JobSchedule;
  try {
    settings = schedule();
  } catch (err) {
    // Reading the settings touches no token, so the message is safe and says which one is missing.
    console.error(`${name}: ${err instanceof Error ? err.message : "the settings cannot be read"}. Nothing was registered.`);
    return 1;
  }
  try {
    return await register(name, settings, token, applyTo);
  } catch (err) {
    console.error(`${name} failed:`, err instanceof Error ? err.name : "unknown");
    return 1;
  }
}

async function register(name: string, schedule: JobSchedule, token: string | undefined, applyTo: string | undefined): Promise<0 | 1 | 2> {
  const { destination, cron, qstashUrl } = schedule;
  if (!token) {
    console.error(`${name}: QSTASH_TOKEN is not set. Nothing was registered.`);
    return 1;
  }
  const apply = applyTo !== undefined;
  const { origin, protocol, host } = new URL(destination);
  // LIVE and TEST share one QStash account, where a name exists once. The name follows the address that is called, so TEST can never
  // take LIVE's name, whatever else is missing in its environment.
  const isLive = host.replace(/\.$/, "").replace(/^www\./, "") === LIVE_SITE_HOST;
  const scheduleId = isLive ? schedule.scheduleId : `${schedule.scheduleId}-test`;
  console.log(`${name}: this is ${isLive ? "the LIVE site" : "not the live site"} (${origin}).`);
  if (protocol !== "https:") {
    console.error(`${name}: the configured site ${origin} is not https. Nothing was registered.`);
    return 1;
  }
  if (apply && applyTo !== origin) {
    console.error(`${name}: --origin ${applyTo} is not the configured site ${origin}. Nothing was registered.`);
    return 1;
  }
  const client = new Client({ token, baseUrl: qstashUrl, devMode: false });

  const existing = (await client.schedules.list()).find((s) => s.scheduleId === scheduleId);
  if (existing) {
    const matches = existing.destination === destination && existing.cron === cron && existing.method.toUpperCase() === "POST" && !existing.isPaused;
    console.log(`${name}: ${scheduleId} already exists (${matches ? "matches the registry" : "DIFFERS from the registry, or is paused; left unchanged"}).`);
    if (!matches) return 2;
    if (!apply) return 0;
  } else if (!apply) {
    console.log(`${name}: dry run. Would create ${scheduleId}: cron "${cron}" -> ${destination}. Pass --apply --origin ${origin} to create it.`);
    return 0;
  } else {
    await client.schedules.create({ destination, cron, scheduleId });
    console.log(`${name}: created ${scheduleId}: cron "${cron}" -> ${destination}.`);
  }
  // One real delivery now, so a wrong key or address shows today and not at the first scheduled run. The jobs are safe to repeat.
  const { messageId } = await client.publishJSON({ url: destination, body: {} });
  console.log(`${name}: test delivery ${messageId} sent. Check that QStash shows it delivered (200 OK).`);
  return 0;
}

/** The origin to apply to, undefined for a dry run. Throws on anything but the two documented forms. */
export function parseApplyOrigin(argv: readonly string[]): string | undefined {
  const { values } = parseArgs({ args: [...argv], options: { apply: { type: "boolean" }, origin: { type: "string" } } });
  if (Boolean(values.apply) !== Boolean(values.origin)) throw new Error("--apply and --origin <https://site> go together");
  return values.origin;
}

/** Returns the exit code. */
export async function runScheduleCli(name: string, schedule: () => JobSchedule, argv: readonly string[]): Promise<0 | 1 | 2> {
  let applyTo: string | undefined;
  try {
    applyTo = parseApplyOrigin(argv);
  } catch (err) {
    console.error(`${name}: ${err instanceof Error ? err.message : "wrong arguments"}. Nothing was registered.`);
    return 1;
  }
  return await registerSchedule(schedule, name, process.env.QSTASH_TOKEN, applyTo);
}
