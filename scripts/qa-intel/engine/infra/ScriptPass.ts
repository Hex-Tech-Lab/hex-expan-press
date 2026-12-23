/**
 * The script pass of the qa-intel runner (2026-12-01, cubic review of PR #165): shell and Python files
 * reach only the rules that declare the "sh" or "py" language, so no TypeScript rule sees shell text.
 *
 * Pure functions, so the routing can be tested without running the runner. scripts/qa-intel.ts
 * calls these and keeps its behaviour.
 */

export type ScriptLanguage = "sh" | "py";

/** The script language of a text file, or undefined when the file is not a shell or Python script. */
export function scriptLanguageOf(filePath: string): ScriptLanguage | undefined {
  if (filePath.endsWith(".py")) return "py";
  if (filePath.endsWith(".sh")) return "sh";
  return undefined;
}

/**
 * The rules that run on one script file: those that declare the file's language. A rule that
 * declares no language never runs on a script, and a file that is not a script runs no rule here.
 */
export function rulesForScriptFile<R extends { languages?: readonly string[] }>(
  filePath: string,
  rules: readonly R[],
): R[] {
  const language = scriptLanguageOf(filePath);
  if (language === undefined) return [];
  return rules.filter((rule) => rule.languages?.includes(language) === true);
}
