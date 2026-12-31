import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const DIR = fileURLToPath(new URL("../../../../../supabase/migrations/", import.meta.url));
const GATE_PARTS =
  /\b(?:enforce_launch_gate|launch_block_reason|strict_active_consent_kinds|revenue_agreement_state|products_launch_gate|creators_is_house_guard|esign_envelopes|house_release_pins|launch_gate_settings|audit_launch_events)\b/i;

/** Migrations that name a part of the launch gate and are not loaded, each with the reason. */
export const NOT_LOADED: Record<string, string> = {
  "20261027110501_deny_client_access_explicit.sql": "client policies on six tables, most of them not in these fixtures",
  "20261118090000_product_authority_head_counts.sql": "names a gate function in a comment only",
  "20261118090100_deny_client_policies_restrictive.sql": "client policies on six tables, most of them not in these fixtures",
  "20261225040000_agreement_order.sql": "submit_consent; reads esign_envelopes and is tested in agreement-order.sql.test.ts",
  "20261226130000_consent_inputs.sql": "consent input rules; names esign_envelopes in a comment only",
  "20261231030000_answers_and_consent_c1.sql": "names a gate function in a comment only; tested in c1-answers.pairwise.test.ts",
};

const read = (name: string) => readFileSync(`${DIR}${name}`, "utf8");

/** Every migration that names a part of the launch gate, in the order they are applied. */
export const migrationsNamingTheGate = (): string[] =>
  readdirSync(DIR).filter((name) => name.endsWith(".sql") && GATE_PARTS.test(read(name))).sort();

/**
 * The migrations the launch-gate tests run on. A new migration that names a part of the gate is loaded without a change here.
 * If it does not belong in these tests, it must be named in NOT_LOADED, so none is left out unseen.
 */
export const launchGateMigrations = (): Array<{ name: string; sql: string }> =>
  migrationsNamingTheGate().filter((name) => !(name in NOT_LOADED)).map((name) => ({ name, sql: read(name) }));
