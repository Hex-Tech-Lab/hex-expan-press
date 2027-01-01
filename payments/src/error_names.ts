const CAUSE_DEPTH = 5;

/** Codes with a fixed shape: of Node (ECONNRESET, ERR_..., UND_ERR_...), of Postgres (23505, and the classes P0, XX, F0 and HV) and of its web interface (PGRST116). */
const CODE = /^(?:E[A-Z]{2,20}|(?:UND_)?ERR_[A-Z0-9_]{1,40}|PGRST\d{1,3}|(?:\d[0-9A-Z]|P0|XX|F0|HV)[0-9A-Z]{3})$/;

/** The class name of an error. A name is set by whoever made the error, so one that does not look like a name is left out. */
export function errorClass(err: unknown): string {
  if (!(err instanceof Error)) return "non-Error";
  return /^[A-Za-z_$][\w$]{0,63}$/.test(err.name) ? err.name : "Error";
}

/**
 * An error for a log line or a report on the buyers' side: its class name and the facts that cannot hold anybody's data, which are the
 * HTTP status, a code of a fixed shape, and whether a repeat can help. Never the message: it can hold an email address.
 */
export function errorFacts(err: unknown): string {
  if (!(err instanceof Error)) return "non-Error";
  const given = err as unknown as Record<string, unknown>;
  const status = [given.statusCode, given.status, given.httpStatus].find((value) => Number.isInteger(value) && (value as number) >= 100 && (value as number) <= 599);
  const facts = [
    status === undefined ? "" : `status ${status}`,
    typeof given.code === "string" && CODE.test(given.code) ? `code ${given.code}` : "",
    typeof given.retryable === "boolean" ? (given.retryable ? "retryable" : "not retryable") : "",
    typeof given.definite === "boolean" ? (given.definite ? "certainly not accepted" : "may have been accepted") : "",
  ].filter(Boolean);
  return facts.length > 0 ? `${errorClass(err)} (${facts.join(", ")})` : errorClass(err);
}

/** The facts of an error and of its causes, for a log line. */
export function errorNames(err: unknown): string {
  const names: string[] = [];
  for (let at = err; at !== undefined && at !== null && names.length <= CAUSE_DEPTH; at = at instanceof Error ? at.cause : undefined) {
    names.push(errorFacts(at));
  }
  return names.join(", caused by ") || "non-Error";
}
