import { existsSync, mkdirSync, mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { withSentryConfig } from "@sentry/nextjs/config";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.resetModules();
});

/** An empty app directory, seen by the Sentry build step as a production build on Vercel. */
function vercelBuildIn(): string {
  const project = mkdtempSync(join(tmpdir(), "sentry-build-"));
  mkdirSync(join(project, "app"));
  vi.spyOn(process, "cwd").mockReturnValue(project);
  vi.stubEnv("VERCEL", "1");
  vi.stubEnv("VERCEL_ENV", "production");
  process.argv.push("build");
  return project;
}

async function resolveConfig(config: unknown): Promise<void> {
  if (typeof config === "function") await (config as (phase: string, context: object) => unknown)("phase-production-build", { defaultConfig: {} });
}

it("a build on Vercel gets no public route that we did not write", async () => {
  const project = vercelBuildIn();
  try {
    await resolveConfig((await import("../next.config")).default);
    expect(readdirSync(join(project, "app"))).toEqual([]);

    // The same build step without our switch does write one: the check above can fail.
    await resolveConfig(withSentryConfig({}, { silent: true }));
    expect(existsSync(join(project, "app", "sentry-tunnel"))).toBe(true);
  } finally {
    process.argv.pop();
  }
});
