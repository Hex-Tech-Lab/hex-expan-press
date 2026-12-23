import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ADR_DIR = fileURLToPath(new URL("../../docs/adr/", import.meta.url));

/** Every numbered decision record must be listed exactly once in the index, and every index link must open a file. */
describe("docs/adr index", () => {
  const files = readdirSync(ADR_DIR).filter((name) => /^\d{4}-.+\.md$/.test(name)).sort();
  const index = readFileSync(`${ADR_DIR}README.md`, "utf8");
  const linked = [...index.matchAll(/\]\((\d{4}-[^)]+\.md)\)/g)].map((match) => match[1]).sort();

  it("lists each record once, with no missing, extra or repeated row", () => {
    expect(files.length).toBeGreaterThan(0);
    expect(linked).toEqual(files);
  });
});
