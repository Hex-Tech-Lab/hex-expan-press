import { describe, expect, test } from "vitest";
import * as glob from "glob";
import { fileURLToPath } from "url";
import { FULL_MODE_CODE_GLOBS, codeFileInFullScope } from "../scan-scope";

const repo = fileURLToPath(new URL("../../../", import.meta.url));
const scanned = FULL_MODE_CODE_GLOBS.flatMap((pattern) => glob.sync(pattern, { cwd: repo, ignore: "**/node_modules/**" }));

describe("full-mode TypeScript scope", () => {
  // R11: payments/ and src/ were outside the full scan, so their findings never reached the gate.
  test("covers payments/ TypeScript", () => {
    expect(scanned.some((f) => f.startsWith("payments/"))).toBe(true);
  });

  test("covers src/ TypeScript", () => {
    expect(scanned.some((f) => f.startsWith("src/"))).toBe(true);
  });

  test("keeps web/ in scope", () => {
    expect(scanned.some((f) => f.startsWith("web/"))).toBe(true);
  });

  test("covers scripts/ops, which acts on live products, and nothing else under scripts/", () => {
    const scripts = scanned.filter((f) => f.startsWith("scripts/"));
    expect(scripts).toContain("scripts/ops/launch_product.ts");
    expect(scripts.filter((f) => !f.startsWith("scripts/ops/"))).toEqual([]);
  });
});

describe("codeFileInFullScope (diff mode uses the full-mode file set)", () => {
  test("agrees with FULL_MODE_CODE_GLOBS on every tracked TypeScript file the globs pick", () => {
    for (const f of scanned) expect(codeFileInFullScope(f), f).toBe(true);
  });

  test("keeps root pipeline scripts and the rest of scripts/ out, as the full scan does", () => {
    for (const f of ["harvest.ts", "creator_scan.ts", "scripts/verify_freeze.ts", "scripts/qa-intel.ts"]) {
      expect(codeFileInFullScope(f), f).toBe(false);
    }
  });

  test("normalizes Windows separators", () => {
    expect(codeFileInFullScope("payments\\src\\ledger.ts")).toBe(true);
    expect(codeFileInFullScope("web\\app\\page.tsx")).toBe(true);
  });

  test("skips dot-prefixed paths and node_modules, which the full-mode globs never enumerate", () => {
    for (const f of ["web/.next/types/x.ts", "web/app/.hidden.ts", "payments/node_modules/pkg/index.ts", "src/.cache/a.ts"]) {
      expect(codeFileInFullScope(f), f).toBe(false);
    }
  });

  test("takes .tsx only under web/ and worker/", () => {
    expect(codeFileInFullScope("src/x.tsx")).toBe(false);
    expect(codeFileInFullScope("worker/a/b.tsx")).toBe(true);
  });
});
