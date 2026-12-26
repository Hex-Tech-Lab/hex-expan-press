import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const DIR = fileURLToPath(new URL("../../../../../supabase/migrations/", import.meta.url));
const COMMENT = /--[^\n]*|\/\*[\s\S]*?\*\//g;
/** A gate function (its text or who may run it), the gate trigger, or a table the gate reads or writes. */
const GATE_PART = new RegExp(
  [
    String.raw`\bfunction\s+(?:if\s+exists\s+)?public\.(?:enforce_launch_gate|launch_block_reason|strict_active_consent_kinds|revenue_agreement_state)\b`,
    String.raw`\btrigger\s+(?:if\s+exists\s+)?products_launch_gate\b`,
    String.raw`\btable\s+(?:if\s+(?:not\s+)?exists\s+)?public\.(?:esign_envelopes|house_release_pins|launch_gate_settings|audit_launch_events)\b`,
  ].join("|"),
  "i",
);

export const changesLaunchGate = (sql: string): boolean => GATE_PART.test(sql.replace(COMMENT, ""));

/** Every migration that changes the launch gate, in the order they are applied. Found by content, so a later one is tested without a change here. */
export function launchGateMigrations(): Array<{ name: string; sql: string }> {
  return readdirSync(DIR)
    .filter((name) => name.endsWith(".sql"))
    .sort()
    .map((name) => ({ name, sql: readFileSync(`${DIR}${name}`, "utf8") }))
    .filter(({ sql }) => changesLaunchGate(sql));
}
