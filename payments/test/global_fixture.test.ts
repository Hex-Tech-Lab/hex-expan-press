import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, it, expect } from "vitest";

// The committed global fixture is the settings source for global.json in every test run (tests/setup/providers.setup.ts). No suite
// reads the gitignored data/settings/global.json, so a developer's local copy cannot change a test result, and CI (which has no file)
// sees the same settings as a local run.
const FIXTURE = fileURLToPath(new URL("../../tests/fixtures/global.fixture.json", import.meta.url));

describe("committed global fixture (test settings source)", () => {
  it("the setup points EXPAN_SETTINGS_GLOBAL at the committed fixture, not at disk", () => {
    expect(process.env.EXPAN_SETTINGS_GLOBAL).toBe(readFileSync(FIXTURE, "utf8"));
  });

  it("the fixture is a JSON object with no machine-specific paths", () => {
    const text = readFileSync(FIXTURE, "utf8");
    const parsed: unknown = JSON.parse(text);
    expect(parsed && typeof parsed === "object" && !Array.isArray(parsed)).toBe(true);
    expect(text).not.toMatch(/\/home\//);
    expect(text).not.toMatch(/[A-Za-z]:\\\\/);
  });
});
