export interface Finding {
  file: string;
  severity: "low" | "medium" | "high" | "critical";
  title: string;
  why: string;
  fix: string;
  /** Identity of the matched code (matchOf). Set by rules whose accepted exceptions must not cover other code. */
  match?: string;
}
