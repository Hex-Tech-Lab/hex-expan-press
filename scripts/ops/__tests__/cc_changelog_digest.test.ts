// Unit tests for the Claude Code changelog digest. Pure parsing and diffing only: no network, no .env.
import { describe, expect, it } from "vitest";
import { buildDigest, compareVersions, isRelevant, parseChangelog, renderMarkdown } from "../cc_changelog_digest";

const FIXTURE = [
  "# Changelog",
  "",
  "## 2.1.332",
  "",
  "- Added a `PreSkillShellCommand` hook event that can refuse a skill's shell commands",
  "- Fixed a freeze in the terminal",
  "",
  "## 2.1.331",
  "",
  "- Added `maxEffortLevel` to cap effort per model in settings",
  "- Fixed `/loop` timing",
  "",
  "## 2.1.9",
  "",
  "- Fixed an old thing with MCP servers",
  "",
].join("\n");

describe("parseChangelog", () => {
  it("returns sections newest first with their bullet items", () => {
    const sections = parseChangelog(FIXTURE);
    expect(sections.map((s) => s.version)).toEqual(["2.1.332", "2.1.331", "2.1.9"]);
    expect(sections[0].items).toHaveLength(2);
    expect(sections[1].items[0]).toContain("maxEffortLevel");
  });

  it("ignores bullets that appear before the first version heading", () => {
    expect(parseChangelog("- stray\n## 1.0.0\n- real")).toEqual([{ version: "1.0.0", items: ["real"] }]);
  });

  it("handles CRLF line endings", () => {
    expect(parseChangelog("## 1.2.3\r\n- item\r\n")).toEqual([{ version: "1.2.3", items: ["item"] }]);
  });
});

describe("compareVersions", () => {
  it("compares numerically, not as strings", () => {
    expect(compareVersions("2.1.10", "2.1.9")).toBeGreaterThan(0);
    expect(compareVersions("2.1.331", "2.1.332")).toBeLessThan(0);
    expect(compareVersions("2.1.332", "2.1.332")).toBe(0);
  });
});

describe("buildDigest", () => {
  it("reports only releases newer than the last seen version", () => {
    const digest = buildDigest(parseChangelog(FIXTURE), "2.1.331");
    expect(digest.newer.map((s) => s.version)).toEqual(["2.1.332"]);
    expect(digest.latest).toBe("2.1.332");
  });

  it("shows only the newest release on first run, when nothing was seen", () => {
    const digest = buildDigest(parseChangelog(FIXTURE), null);
    expect(digest.newer.map((s) => s.version)).toEqual(["2.1.332"]);
  });

  it("returns nothing new when already up to date", () => {
    const digest = buildDigest(parseChangelog(FIXTURE), "2.1.332");
    expect(digest.newer).toEqual([]);
    expect(digest.flagged).toEqual([]);
  });

  it("flags only the entries that touch our features", () => {
    const digest = buildDigest(parseChangelog(FIXTURE), "2.1.9");
    const flaggedItems = digest.flagged.flatMap((s) => s.items);
    expect(flaggedItems.some((i) => i.includes("PreSkillShellCommand"))).toBe(true);
    expect(flaggedItems.some((i) => i.includes("maxEffortLevel"))).toBe(true);
    expect(flaggedItems.some((i) => i.includes("freeze"))).toBe(false);
  });
});

describe("isRelevant", () => {
  it("matches case-insensitively", () => {
    expect(isRelevant("A new ONFAILURE option", ["onFailure"])).toBe(true);
    expect(isRelevant("Unrelated polish", ["hook"])).toBe(false);
  });
});

describe("renderMarkdown", () => {
  it("says so when there is nothing new", () => {
    const text = renderMarkdown(buildDigest(parseChangelog(FIXTURE), "2.1.332"), "2.1.332");
    expect(text).toContain("No new release since the last check.");
  });

  it("lists flagged entries under their version", () => {
    const text = renderMarkdown(buildDigest(parseChangelog(FIXTURE), "2.1.9"), "2.1.9");
    expect(text).toContain("### 2.1.332");
    expect(text).toContain("- Added a `PreSkillShellCommand` hook event");
  });
});
