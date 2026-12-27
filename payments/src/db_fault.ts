/**
 * What may be said of a database fault in an error, a log or a report. Text that comes from Postgres always has a code, and can quote a
 * row: orders hold the buyer's hash and click id. Then only the code is used, with the name of the constraint, which callers read to
 * tell a repeated notice from a real fault. The database keeps the whole text in its own log. A fault without a code is the client's
 * own ("fetch failed", a time limit) and quotes nothing.
 */
export function dbFault(error: { message: string; code?: string | null }): string {
  if (!error.code) return error.message;
  const constraint = /\bconstraint "(\w+)"/.exec(error.message)?.[1];
  return `code ${error.code}${constraint ? `, constraint "${constraint}"` : ""}`;
}
