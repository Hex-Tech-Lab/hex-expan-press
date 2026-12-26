/**
 * Scores a review prompt on faults we really had, so two versions of the prompt are compared by numbers and not by feeling.
 *
 *   pnpm exec tsx scripts/lessons/review_exam.ts list            the cases: which commit to review
 *   pnpm exec tsx scripts/lessons/review_exam.ts score <folder>  reads <folder>/<id>.faulty.md and <folder>/<id>.merged.md
 *
 * For each case a reviewer gets the prompt and the commit, and never this file or docs/lessons/review_cases.jsonl. "Found" means that the
 * report on the faulty commit names the file and the fault in its FINDINGS. "False alarm" means that the report on the merged
 * commit, where the fault is gone, still does. The score is a text match: read the misses before you trust it.
 */
import { existsSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { pathToFileURL } from "node:url";

export interface ExamCase { id: number; pr: number; file: string; commit: string; expect: string; merged: string }
export interface Score { found: number[]; missed: number[]; falseAlarms: number[]; noReport: string[] }

export function examCases(jsonl: string): ExamCase[] {
  return jsonl.split("\n").filter((line) => line !== "").flatMap((line) => {
    const row = JSON.parse(line) as Omit<ExamCase, "expect" | "merged"> & { exam?: { expect: string; merged: string } };
    return row.exam ? [{ id: row.id, pr: row.pr, file: row.file, commit: row.commit, ...row.exam }] : [];
  });
}

/** The FINDINGS part of a report. Other parts name files too, for example those that were only read. */
export function findingsOf(report: string): string {
  const start = /FINDINGS\b/.exec(report);
  if (!start) return "";
  const [first, ...lines] = report.slice(start.index + start[0].length).split("\n");
  const end = lines.findIndex(isNextTitle);
  return [first, ...(end === -1 ? lines : lines.slice(0, end))].join("\n");
}
/** `2. CONTRACTS`, or the same title in other letters when nothing but a mark follows it: "2. Deploy order is wrong" is a finding. */
const isNextTitle = (line: string): boolean => {
  const title = /^#*\s*\**\s*\d+\.\s*\**\s*(.*)$/.exec(line)?.[1] ?? "";
  return /^[A-Z_]{5,}\b/.test(title) || /^(contracts|tangents|blind[ _]spots(?:[ _]outside)?|deploy(?:[ _]disk)?|not[ _]checked|manifest|learn)\s*(?:[:*(]|$)/i.test(title);
};

/** File names that many folders have: on their own they do not say which file is meant. */
const COMMON_NAME = /^(route|page|layout|index|handler)\.tsx?$/;
/** Whether a line names this file, by its path, the end of its path, or its name alone when that is telling enough. */
export function namesFile(line: string, file: string): boolean {
  const name = basename(file);
  return (line.match(/[\w.\-/[\]()]+\.\w+/g) ?? []).some((word) => {
    const path = word.replace(/^[(./]+/, "");
    return path === name ? !COMMON_NAME.test(name) || file === name : file === path || file.endsWith(`/${path}`);
  });
}

/** Whether one line of the findings names both the file and the fault. */
export const reports = (report: string, { file, expect }: Pick<ExamCase, "file" | "expect">): boolean =>
  findingsOf(report).split("\n").some((line) => namesFile(line, file) && new RegExp(expect, "i").test(line));

export function score(cases: ExamCase[], read: (name: string) => string | undefined): Score {
  const result: Score = { found: [], missed: [], falseAlarms: [], noReport: [] };
  for (const c of cases) {
    const faulty = read(`${c.id}.faulty.md`);
    const merged = read(`${c.id}.merged.md`);
    if (faulty === undefined) result.noReport.push(`${c.id}.faulty.md`);
    else (reports(faulty, c) ? result.found : result.missed).push(c.id);
    if (merged === undefined) result.noReport.push(`${c.id}.merged.md`);
    else if (reports(merged, c)) result.falseAlarms.push(c.id);
  }
  return result;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [command, folder] = process.argv.slice(2);
  const cases = examCases(readFileSync("docs/lessons/review_cases.jsonl", "utf8"));
  if (command === "list") for (const c of cases) console.log(`${c.id}  faulty ${c.commit}  merged ${c.merged}  (PR #${c.pr})`);
  else if (command === "score" && folder) {
    console.log(JSON.stringify(score(cases, (name) => (existsSync(join(folder, name)) ? readFileSync(join(folder, name), "utf8") : undefined)), null, 1));
  } else {
    console.error("usage: review_exam.ts list | score <folder>");
    process.exitCode = 2;
  }
}
