// Shared vitest setup for the root config, which covers the root and web suites. providers.json and global.json are pinned to committed
// fixtures in tests/fixtures, so no suite reads either from the gitignored data/settings. The registry reads EXPAN_SETTINGS_<NAME> before
// any disk file. global.fixture.json sets only the admin allowlist; the other global sections take the inline DEFAULT_GLOBAL values, which
// are part of the code under test, so a change there does change test results.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const fixtures = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "fixtures");
process.env.EXPAN_SETTINGS_PROVIDERS = readFileSync(path.join(fixtures, "providers.fixture.json"), "utf8");
process.env.EXPAN_SETTINGS_GLOBAL = readFileSync(path.join(fixtures, "global.fixture.json"), "utf8");
// This override wins over the fixture, so a value in the shell would decide results. A case that needs it sets it.
delete process.env.DELIVERY_DOWNLOAD_ORIGIN;

// Audit H7 (2026-12-19): CLAUDE.md warns that ledger tests write to public.orders. A shell or .env that points SUPABASE_URL at
// the production database must stop the run before any suite connects. The ref is PRODUCTION_SUPABASE_REF in
// payments/src/settings_registry.ts (copied, because importing the registry here would load it before the fixtures above are set;
// payments/test/test_setup_guard.test.ts keeps the two equal).
export const PRODUCTION_DATABASE_REF = "hywqftbcjhfjegypzpzd";

/** Throws when SUPABASE_URL or NEXT_PUBLIC_SUPABASE_URL names the production database. Exported so a test can exercise it. */
export function assertNotProductionDatabase(env: Record<string, string | undefined>): void {
  for (const name of ["SUPABASE_URL", "NEXT_PUBLIC_SUPABASE_URL"]) {
    const raw = env[name];
    if (!raw) continue;
    let host = "";
    try {
      host = new URL(raw).hostname.toLowerCase().replace(/\.$/, "");
    } catch {
      continue;
    }
    if (host === `${PRODUCTION_DATABASE_REF}.supabase.co` || host.startsWith(`${PRODUCTION_DATABASE_REF}.`)) {
      throw new Error(`${name} points at the production database; tests never run against it. Unset it or load a test .env.`);
    }
  }
}

assertNotProductionDatabase(process.env);
