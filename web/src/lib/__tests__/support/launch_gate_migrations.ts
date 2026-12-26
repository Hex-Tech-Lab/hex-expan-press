import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const DIR = fileURLToPath(new URL("../../../../../supabase/migrations/", import.meta.url));
const DEFINES = /create\s+(?:or\s+replace\s+)?function\s+public\.(?:enforce_launch_gate|launch_block_reason|strict_active_consent_kinds|revenue_agreement_state)\b|create\s+table\s+(?:if\s+not\s+exists\s+)?public\.esign_envelopes\b/i;

/**
 * Every migration that defines a function of the launch gate, or the envelope table it reads, in the order they are applied.
 * Found by content, so a later version of a function is tested without a change here.
 */
export function launchGateMigrations(): Array<{ name: string; sql: string }> {
  return readdirSync(DIR)
    .filter((name) => name.endsWith(".sql"))
    .sort()
    .map((name) => ({ name, sql: readFileSync(`${DIR}${name}`, "utf8") }))
    .filter(({ sql }) => DEFINES.test(sql));
}
