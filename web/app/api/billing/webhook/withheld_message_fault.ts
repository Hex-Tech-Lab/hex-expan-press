/** A failure of the webhook or of the marking job as Sentry and the log see it: the error's class and the HTTP status, never its message, which can carry
 *  buyer data from the provider payload or a downstream response (cubic P2, PR 170). The stack frames are kept for triage; the
 *  stack's first line, which repeats the message, is replaced. */
export function withheldMessageFault(err: unknown, status: number, work = "webhook delivery"): Error {
  const name = err instanceof Error ? err.name : "non-Error";
  const fault = withheldError(err, `${work} failed with ${status} (${name}); message withheld because it may carry buyer data`);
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

/** The frames of an error's stack. A message with several lines is part of the stack and can itself hold lines shaped like frames, so
 *  the frames are taken only from after the message. When the stack does not open with the class name and the current message (it was
 *  changed later), the two cannot be told apart, and no frames are kept. */
function stackFrames(err: Error): string[] {
  const { message, stack } = err;
  if (typeof stack !== "string") return [];
  const start = message === "" ? 0 : stack.indexOf(message);
  if (start === -1) return [];
  const end = message === "" ? stack.search(/\r?\n/) : start + message.length;
  const label = stack.slice(0, message === "" ? end : start);
  const rest = stack.slice(end);
  if (!/^[^\r\n:]*(?:: )?$/.test(label) || !/^\r?\n/.test(rest)) return [];
  return rest.split(/\r?\n/).filter((line) => /^\s+at /.test(line) && /(?::\d+:\d+|<anonymous>|native|index \d+)\)?$/.test(line));
}
