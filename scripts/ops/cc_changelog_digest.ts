// Claude Code changelog digest (ops). Reads the upstream CHANGELOG, returns release sections newer than a
// known version, and flags entries that touch the features this repo depends on (hooks, settings, effort caps,
// MCP servers, skills, headless runs). Pure functions are exported for tests. The CLI is the only I/O.
import { realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

export const CC_WATCH_CONFIG = {
  changelogUrl: "https://raw.githubusercontent.com/anthropics/claude-code/main/CHANGELOG.md",
  fetchTimeoutMs: 20_000,
  // An entry is flagged when it contains any of these terms (case-insensitive). Each maps to a feature we use.
  relevanceTerms: [
    "hook", "onFailure", "settings", "permission", "effort", "model", "MCP", "skill",
    "worktree", "--print", "headless", "subagent", "compact", "CLAUDE.md", "Bash",
  ],
} as const;

export interface ReleaseSection {
  version: string;
  items: string[];
}

export interface DigestResult {
  latest: string | null;
  newer: ReleaseSection[];
  flagged: { version: string; items: string[] }[];
}

const HEADING = /^##\s+(\d+\.\d+\.\d+)\s*$/;

export function parseChangelog(markdown: string): ReleaseSection[] {
  const sections: ReleaseSection[] = [];
  let current: ReleaseSection | null = null;
  for (const line of markdown.split(/\r?\n/)) {
    const heading = HEADING.exec(line);
    if (heading) {
      current = { version: heading[1], items: [] };
      sections.push(current);
      continue;
    }
    if (current && line.startsWith("- ")) current.items.push(line.slice(2).trim());
  }
  return sections;
}

export function compareVersions(a: string, b: string): number {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

export function isRelevant(item: string, terms: readonly string[]): boolean {
  const lower = item.toLowerCase();
  return terms.some((term) => lower.includes(term.toLowerCase()));
}

// `lastSeen` null means the job has never run: report only the newest release, so the first digest is short.
export function buildDigest(
  sections: ReleaseSection[],
  lastSeen: string | null,
  terms: readonly string[] = CC_WATCH_CONFIG.relevanceTerms,
): DigestResult {
  const latest = sections.length > 0 ? sections[0].version : null;
  const newer =
    lastSeen === null
      ? sections.slice(0, 1)
      : sections.filter((s) => compareVersions(s.version, lastSeen) > 0);
  const flagged = newer
    .map((s) => ({ version: s.version, items: s.items.filter((item) => isRelevant(item, terms)) }))
    .filter((s) => s.items.length > 0);
  return { latest, newer, flagged };
}

export function renderMarkdown(digest: DigestResult, lastSeen: string | null): string {
  const lines: string[] = [];
  lines.push(`# Claude Code changelog digest`);
  lines.push(`Latest upstream: ${digest.latest ?? "unknown"}. Last seen: ${lastSeen ?? "never"}.`);
  if (digest.newer.length === 0) {
    lines.push("", "No new release since the last check.");
    return lines.join("\n");
  }
  lines.push("", `## Flagged for this setup (${digest.flagged.length} release(s))`);
  for (const s of digest.flagged) {
    lines.push(`### ${s.version}`);
    for (const item of s.items) lines.push(`- ${item}`);
  }
  if (digest.flagged.length === 0) lines.push("None of the new entries touch our hooks, settings, MCP or skills.");
  lines.push("", `## All new releases (${digest.newer.length})`);
  for (const s of digest.newer) lines.push(`- ${s.version}: ${s.items.length} entries`);
  return lines.join("\n");
}

async function fetchChangelog(url: string): Promise<string> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), CC_WATCH_CONFIG.fetchTimeoutMs);
  try {
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) throw new Error(`changelog fetch failed: ${res.status} ${res.statusText}`);
    return await res.text();
  } finally {
    clearTimeout(timer);
  }
}

function argValue(flag: string): string | undefined {
  const i = process.argv.indexOf(flag);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function main(): Promise<void> {
  const since = argValue("--since") ?? null;
  const file = argValue("--file");
  const markdown = file ? await readFile(file, "utf8") : await fetchChangelog(CC_WATCH_CONFIG.changelogUrl);
  const digest = buildDigest(parseChangelog(markdown), since);
  process.stdout.write(renderMarkdown(digest, since) + "\n");
}

function isDirectRun(argv1: string | undefined, moduleUrl: string): boolean {
  if (argv1 === undefined) return false;
  try {
    return realpathSync(argv1) === realpathSync(fileURLToPath(moduleUrl));
  } catch {
    return false;
  }
}

if (isDirectRun(process.argv[1], import.meta.url)) {
  main().catch((err: unknown) => {
    console.error("[cc_changelog_digest]", err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  });
}
