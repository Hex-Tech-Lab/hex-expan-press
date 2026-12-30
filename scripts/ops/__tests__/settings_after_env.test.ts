// The settings registry takes EXPAN_SETTINGS_GLOBAL when it is imported, so a command must load .env first (cubic, PR 259).
// Each command runs as its own process in an empty folder with a .env of its own. No network: a preload answers every fetch with no rows.
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, expect, it } from "vitest";

const root = fileURLToPath(new URL("../../../", import.meta.url));
let folder: string;
beforeEach(() => { folder = mkdtempSync(path.join(os.tmpdir(), "settings-after-env-")); });
afterEach(() => { rmSync(folder, { recursive: true, force: true }); });

it.each([
  ["usage_watch.ts", { usage_watch: { warn_ratio: 0.55, endpoints: { vercel_cli: "/nonexistent" } } }, /"warn_ratio": 0\.55/],
  ["stuck_report.ts", { delivery: { stuck_claim_after_seconds: 1234 } }, /1234/],
])("%s obeys a setting from .env", (command, settings, shown) => {
  writeFileSync(path.join(folder, ".env"), `EXPAN_SETTINGS_GLOBAL=${JSON.stringify(settings)}\nSUPABASE_URL=https://unit.supabase.example\nSUPABASE_SECRET_KEY=not-a-key\n`);
  const offline = path.join(folder, "offline.mjs");
  writeFileSync(offline, 'globalThis.fetch = async () => new Response("[]", { headers: { "content-type": "application/json", "content-range": "*/0" } });\n');
  const run = spawnSync(process.execPath, ["--import", import.meta.resolve("tsx"), "--import", pathToFileURL(offline).href, path.join(root, "scripts/ops", command), "--json"], {
    cwd: folder,
    encoding: "utf8",
    timeout: 30_000,
    env: { PATH: process.env.PATH, HOME: folder },
  });
  expect(run.stdout, run.stderr).toMatch(shown);
  // Only the result goes to stdout. What is said about the settings goes to stderr.
  if (command === "usage_watch.ts") expect(() => JSON.parse(run.stdout) as unknown, run.stdout).not.toThrow();
  expect(run.stdout).not.toContain("[settings_registry]");
  expect(run.stderr).toContain("[settings_registry] EXPAN_SETTINGS_GLOBAL supplies global.json");
}, 40_000);
