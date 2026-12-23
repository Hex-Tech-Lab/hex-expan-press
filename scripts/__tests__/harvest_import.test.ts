import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

// score.ts imports harvest.ts for its lookup helpers. Importing it must not start a harvest: five engines, paid APIs, a new run.
let dir: string;
const cwd = process.cwd();
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "harvest-import-"));
  process.chdir(dir);
});
afterEach(() => {
  process.chdir(cwd);
  rmSync(dir, { recursive: true, force: true });
  vi.unstubAllGlobals();
});

it("importing harvest.ts makes no request and creates no run", async () => {
  const fetchMock = vi.fn(async () => new Response("{}"));
  vi.stubGlobal("fetch", fetchMock);
  const mod = await import("../../harvest.ts");
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(typeof mod.fetchDecodo).toBe("function");
  expect(fetchMock).not.toHaveBeenCalled();
  expect(readdirSync(join(dir, "data"))).toEqual(["cache"]);
});
