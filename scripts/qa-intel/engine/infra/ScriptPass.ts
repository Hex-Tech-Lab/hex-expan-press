/**
 * The script pass of the qa-intel runner (2026-12-01, cubic review of PR #165): shell and Python files
 * reach only the rules that declare the "sh" or "py" language. The runner's separate text pass also
 * runs the conflict-marker rule on every text file, scripts included.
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

/**
 * Runs the script pass: each shell or Python file, read once, through the rules for its language.
 * Every rule sees the whole list it was given as allFiles, not only the scripts.
 * The reader is passed in, so the runner's dispatch is tested without touching the disk.
 */
export function runScriptPass<F>(
  files: readonly string[],
  rules: readonly { languages?: readonly string[]; check: (ctx: never) => F[] }[],
  readText: (filePath: string) => string,
): F[] {
  const scripts = files.filter((f) => scriptLanguageOf(f) !== undefined);
  return scripts.flatMap((filePath) => {
    const text = readText(filePath);
    const ctx = { filePath, ast: { getText: () => text }, graph: undefined, allFiles: files };
    return rulesForScriptFile(filePath, rules).flatMap((rule) => rule.check(ctx as never));
  });
}
