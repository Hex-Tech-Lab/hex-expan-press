import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { examCases, findingsOf, namesFile, reports, score } from "../review_exam";

const jsonl = readFileSync("docs/lessons/review_cases.jsonl", "utf8");
const rows = jsonl.trim().split("\n").map((line) => JSON.parse(line) as { id: number; class: string; commit: string; text: string; exam?: { expect: string; merged: string } });
const one = { id: 1, pr: 9, file: "src/a.ts", commit: "c", expect: "signed_by", merged: "m" };
const report = (line: string, other = "") => `VERDICT: FAIL\n0. REVIEWED: x\n1. FINDINGS (P0->P2):\n| F1 | ${line} |\n2. CONTRACTS: ${other}\n`;

describe("docs/lessons/review_cases.jsonl", () => {
  it("gives every case its own id, a class and the full commit that had the fault", () => {
    expect(new Set(rows.map((r) => r.id)).size).toBe(rows.length);
    for (const r of rows) {
      expect(r.class).toMatch(/^[a-z_]+$/);
      expect(r.commit).toMatch(/^[0-9a-f]{40}$/);
    }
  });
  it("has exam cases whose pattern matches the finding itself", () => {
    const exam = rows.filter((r) => r.exam);
    expect(exam.length).toBeGreaterThanOrEqual(10);
    for (const r of exam) {
      expect(r.text).toMatch(new RegExp(r.exam?.expect ?? "never", "i"));
      expect(r.exam?.merged).toMatch(/^[0-9a-f]{40}$/);
    }
  });
});

describe("scoring", () => {
  it.each([
    ["| src/a.ts:3 |", "src/a.ts", true],
    ["| a.ts:3 |", "src/a.ts", true],
    ["callback/route.ts:3", "web/app/auth/callback/route.ts", true],
    ["web/app/books/[handle]/x.ts:3", "web/app/books/[handle]/x.ts", true],
    ["checkout/route.ts:3", "web/app/auth/callback/route.ts", false],
    ["route.ts:3", "web/app/auth/callback/route.ts", false],
    ["data.ts:3", "src/a.ts", false],
  ])("%s for %s: %s", (line, file, named) => expect(namesFile(line, file)).toBe(named));
  it("reads only the findings, line by line", () => {
    expect(reports(report("a.ts:3 no signed_by filter"), one)).toBe(true);
    expect(reports(report("a.ts:3 too slow", "a.ts signed_by OK"), one)).toBe(false);
    expect(reports(report("b.ts:3 no signed_by filter\n| F2 | a.ts:9 too slow"), one)).toBe(false);
    expect(findingsOf("VERDICT: PASS")).toBe("");
    for (const title of ["Contracts:", "**Contracts**", "Not Checked:", "NOT CHECKED:", "BLIND_SPOTS_OUTSIDE"]) expect(findingsOf(`1. FINDINGS\n| F1 |\n2. ${title} a.ts signed_by`)).not.toContain("signed_by");
    for (const words of ["Deployment order in", "Deploy order in", "Learned that"]) expect(findingsOf(`1. FINDINGS\n1. x\n2. ${words} a.ts signed_by`)).toContain("signed_by");
  });
  it("counts finds, misses, false alarms and missing reports", () => {
    const files: Record<string, string> = {
      "1.faulty.md": report("a.ts no signed_by"), "1.merged.md": report("a.ts no signed_by"), "2.faulty.md": "VERDICT: PASS", "2.merged.md": "VERDICT: PASS",
    };
    expect(score([one, { ...one, id: 2 }, { ...one, id: 3 }], (name) => files[name])).toEqual({
      found: [1], missed: [2], falseAlarms: [1], noReport: ["3.faulty.md", "3.merged.md"],
    });
  });
  it("takes only the rows marked for the exam", () => {
    expect(examCases('{"id":1}\n{"id":2,"pr":3,"file":"f","commit":"c","exam":{"expect":"x","merged":"m"}}\n')).toEqual([{ id: 2, pr: 3, file: "f", commit: "c", expect: "x", merged: "m" }]);
  });
});
