import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ADR_DIR = fileURLToPath(new URL("../../docs/adr/", import.meta.url));
const PRIVATE_HEADING = "## Held in the private register";
const LINKED_ROW = /^\| \[(\d{4})\]\((\1-[^)|]+\.md)\) \| [^|]*\S[^|]* \|$/;
const PRIVATE_ROW = /^\| (\d{4}) \| [^|\][]*\S[^|\][]* \|$/;

/** Every nonblank line after the table's separator, up to the first blank line. A section without exactly one table fails. */
function tableRows(section: string): string[] {
  const parts = section.split(/^\| ADR \| Title \|\n\|---\|---\|\n/m);
  if (parts.length !== 2) throw new Error(`expected one ADR table, found ${parts.length - 1}`);
  return parts[1].split(/\n\s*\n/)[0].split("\n").filter((line) => line.trim() !== "");
}

/** The files the public table links to and the numbers the private table names. Throws on any row in another shape. */
function parseIndex(index: string): { linked: string[]; privateNumbers: string[] } {
  const sections = index.split(PRIVATE_HEADING);
  if (sections.length !== 2) throw new Error("expected one private register section");
  const cell = (pattern: RegExp, group: number) => (row: string): string => {
    const match = pattern.exec(row);
    if (!match) throw new Error(`malformed ADR index row: ${row}`);
    return match[group];
  };
  return {
    linked: tableRows(sections[0]).map(cell(LINKED_ROW, 2)),
    privateNumbers: tableRows(sections[1]).map(cell(PRIVATE_ROW, 1)),
  };
}

describe("docs/adr index", () => {
  const files = readdirSync(ADR_DIR).filter((name) => /^\d{4}-.+\.md$/.test(name)).sort();
  const index = readFileSync(`${ADR_DIR}README.md`, "utf8");

  it("lists each public record once, with no missing, extra or repeated row", () => {
    expect(files.length).toBeGreaterThan(0);
    expect(parseIndex(index).linked.sort()).toEqual(files);
  });

  it("names each private record once, and never one that has a public file", () => {
    const { privateNumbers } = parseIndex(index);
    expect(new Set(privateNumbers).size).toBe(privateNumbers.length);
    expect(files.filter((name) => privateNumbers.includes(name.slice(0, 4)))).toEqual([]);
  });

  const table = "| ADR | Title |\n|---|---|\n";
  const good = "| [0001](0001-a.md) | A |";
  const fixture = (publicRow: string, privateRow = "| 0002 | B |") =>
    `${table}${good}\n${publicRow}\n\n${PRIVATE_HEADING}\n\n${table}${privateRow}\n`;

  it("accepts well-formed rows", () => {
    expect(parseIndex(fixture("| [0003](0003-c.md) | C |"))).toEqual({ linked: ["0001-a.md", "0003-c.md"], privateNumbers: ["0002"] });
  });

  it.each([
    ["a public row without a link", fixture("| 0003 | C |")],
    ["a public row without pipes", fixture("0003 C")],
    ["a public row without a number", fixture("| none | C |")],
    ["a link to another number's file", fixture("| [0003](0004-d.md) | C |")],
    ["a public row without a title", fixture("| [0003](0003-c.md) |  |")],
    ["a private row that links to its record", fixture(good, "| [0002](0002-b.md) | B |")],
    ["a second public table", fixture(`${good}\n\n${table}${good}`)],
  ])("rejects %s", (_name, broken) => {
    expect(() => parseIndex(broken)).toThrow(/malformed ADR index row|expected one/);
  });
});
