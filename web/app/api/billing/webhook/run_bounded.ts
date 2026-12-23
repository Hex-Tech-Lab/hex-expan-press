/** Run `work` with an AbortSignal for at most `timeoutMs`. On timeout, abort the signal and settle to `onTimeout` so a
 *  stalled call cannot pile up open requests. The race keeps the response bounded even if the abort doesn't settle promptly. */
export function runBounded<T>(
  work: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
  onTimeout: T,
): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<T>((resolve) => {
    timer = setTimeout(() => { controller.abort(); resolve(onTimeout); }, timeoutMs);
  });
  // .finally, not try/finally: eslint-plugin-security-node crashes on a TryStatement with no catch.
  // The async wrapper turns a synchronous throw from work into a rejection, so .finally still clears the timer.
  return Promise.race([(async () => work(controller.signal))(), timeout]).finally(() => clearTimeout(timer));
}
