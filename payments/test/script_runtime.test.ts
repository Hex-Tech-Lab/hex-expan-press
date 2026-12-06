import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { isMissingFault, loadEndpointsSection, resetRegistryInvalidFaultsForTest } from "../src/settings_registry";
import { runScript } from "../src/script_runtime";

const savedExitCode = process.exitCode;

beforeEach(() => {
  resetRegistryInvalidFaultsForTest();
  process.exitCode = undefined;
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  process.exitCode = savedExitCode;
  vi.restoreAllMocks();
});

describe("runScript", () => {
  it("a clean run leaves the exit code alone", async () => {
    await runScript(() => undefined);
    expect(process.exitCode).toBeUndefined();
  });

  it("a thrown error exits 1 and is written to stderr", async () => {
    await runScript(() => {
      throw new Error("boom");
    });
    expect(process.exitCode).toBe(1);
    expect(console.error).toHaveBeenCalledWith("[script] failed:", expect.stringContaining("boom"));
  });

  it("an invalid settings value exits 1 and names the fault", async () => {
    loadEndpointsSection("bad");
    await runScript(() => undefined);
    expect(process.exitCode).toBe(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining("invalid settings value"));
  });

  it("a missing settings file is reported but does not fail the script", async () => {
    expect(isMissingFault("missing/unreadable")).toBe(true);
    expect(isMissingFault("missing")).toBe(true);
    expect(isMissingFault("invalid endpoints section (expected object)")).toBe(false);
    await runScript(() => undefined);
    expect(process.exitCode).toBeUndefined();
  });
});

// Every script that imports payments/src must run through runScript, so a new script cannot skip the failure rule.
// audio_qa_layers.ts and narrate_book_preview_audio.ts are library modules imported by other scripts, with no entry point.
const LIBRARY_ONLY = new Set(["scripts/audio_qa_layers.ts", "scripts/narrate_book_preview_audio.ts"]);

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) return walk(full);
    return full.endsWith(".ts") ? [full] : [];
  });
}

describe("every payments-importing script runs through runScript", () => {
  const repoRoot = path.resolve(__dirname, "..", "..");
  const scripts = walk(path.join(repoRoot, "scripts")).filter((file) => !file.includes(`${path.sep}__tests__${path.sep}`));
  const importers = scripts.filter((file) => /payments\/src/.test(readFileSync(file, "utf8")));

  it("finds the payments-importing scripts", () => {
    expect(importers.length).toBeGreaterThan(0);
  });

  it.each(importers.map((file) => [path.relative(repoRoot, file), file] as const))("%s calls runScript", (rel, file) => {
    if (LIBRARY_ONLY.has(rel)) return;
    expect(readFileSync(file, "utf8")).toMatch(/runScript\(/);
  });
});
