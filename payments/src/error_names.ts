const CAUSE_DEPTH = 5;

/** The class names of an error and of its causes, for a log line. Never a message: on the buyers' side it can hold an email address. */
export function errorNames(err: unknown): string {
  const names: string[] = [];
  for (let at = err; at !== undefined && at !== null && names.length <= CAUSE_DEPTH; at = at instanceof Error ? at.cause : undefined) {
    names.push(at instanceof Error ? at.name : "non-Error");
  }
  return names.join(", caused by ") || "non-Error";
}
