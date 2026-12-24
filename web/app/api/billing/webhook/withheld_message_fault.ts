/** The webhook failure as Sentry and the log see it: the error's class and the HTTP status, never its message, which can carry
 *  buyer data from the provider payload or a downstream response (cubic P2, PR 170). The stack frames are kept for triage; the
 *  stack's first line, which repeats the message, is replaced. */
export function withheldMessageFault(err: unknown, status: number): Error {
  const name = err instanceof Error ? err.name : "non-Error";
  const fault = withheldError(err, `webhook delivery failed with ${status} (${name}); message withheld because it may carry buyer data`);
  // The cause chain (for example a ledger dual-write error wrapping the database error) keeps each cause's class and frames,
  // with its message withheld too, so Sentry still shows the root cause (cubic P2, PR 175). The depth is bounded.
  let source: unknown = err instanceof Error ? err.cause : undefined;
  let tail: Error = fault;
  for (let depth = 0; depth < WITHHELD_CAUSE_DEPTH && source !== undefined && source !== null; depth += 1) {
    const sourceName = source instanceof Error ? source.name : "non-Error";
    const link = withheldError(source, `caused by ${sourceName}; message withheld`);
    tail.cause = link;
    tail = link;
    source = source instanceof Error ? source.cause : undefined;
  }
  return fault;
}

const WITHHELD_CAUSE_DEPTH = 5;

/** A copy of `err` carrying `message`, its class name and its stack frames, without its own message. */
function withheldError(err: unknown, message: string): Error {
  const name = err instanceof Error ? err.name : "non-Error";
  const copy = new Error(message);
  copy.name = name;
  copy.stack = [`${name}: [message withheld]`, ...(err instanceof Error ? stackFrames(err) : [])].join("\n");
  return copy;
}

/** The frames of an error's stack. A message with several lines is part of the stack and can itself hold lines that start with "at",
 *  so the message is cut off first, and a line then counts only when it ends like a frame does: a position, or no source at all. */
function stackFrames(err: Error): string[] {
  if (typeof err.stack !== "string") return [];
  const start = err.stack.indexOf(err.message);
  const rest = start === -1 ? err.stack : err.stack.slice(start + err.message.length);
  return rest.split(/\r?\n/).filter((line) => /^\s+at /.test(line) && /(?::\d+:\d+|<anonymous>|native)\)?$/.test(line));
}
