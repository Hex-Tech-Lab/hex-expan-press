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

/** A real frame points at a code file or a node: module, with line and column: `at name (place)` or `at place`. Any other line could
 *  be message text. Frames without a file, such as (native), say nothing for triage and are dropped. */
const PLACE = String.raw`(?:node:[\w/]+|(?:file://)?/[^\s:]+\.[cm]?[jt]sx?):\d+:\d+`;
const FRAME = new RegExp(String.raw`^\s+at (?:[\w$#.<>[\] ]+ \(${PLACE}\)|(?:async )?${PLACE})$`);
/** An email address inside a path. A package version (name@2.117.1) does not match. */
const EMAIL = /@[\w-]+\.[A-Za-z]{2,}/;

/** The frame lines only. The message is cut out first, because one of its own lines can look like a frame. It must stand exactly
 *  between the stack's header and a line break: a message changed after the stack was made leaves the old text in there. If the
 *  change cut the old text at a line break the two look alike, so each kept line must also be a real frame. */
function stackFrames(stack: string, message: string): string[] {
  const header = (message === "" ? /^[^\n:]*(?:: ?)?(?=\r?\n)/ : /^[^\n:]*: /).exec(stack)?.[0];
  if (header === undefined || !stack.startsWith(message, header.length)) return [];
  const rest = stack.slice(header.length + message.length);
  return /^\r?\n/.test(rest) ? rest.split(/\r?\n/).filter((line) => FRAME.test(line) && !EMAIL.test(line)) : [];
}

/** A copy of `err` carrying `message`, its class name and its stack frames, without its own message. */
function withheldError(err: unknown, message: string): Error {
  const name = err instanceof Error ? err.name : "non-Error";
  const copy = new Error(message);
  copy.name = name;
  const frames = err instanceof Error && typeof err.stack === "string" && typeof err.message === "string" ? stackFrames(err.stack, err.message) : [];
  copy.stack = [`${name}: [message withheld]`, ...frames].join("\n");
  return copy;
}
