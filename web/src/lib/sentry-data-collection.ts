/**
 * What the Sentry SDK may collect (Sentry 11 `dataCollection`). Sentry 11 removed `sendDefaultPii`, so the `false` the three
 * configs set was dropped silently and the SDK fell back to its defaults, which collect user info, cookies, headers, request and
 * response bodies, query strings and stack-frame variables. Checkout URLs and bodies carry a buyer's email address, so nothing
 * here is collected: events keep the error, its stack and the tags this code sets. Found while bringing the configs under the
 * web typecheck (audit H6, 2026-12-19).
 */
export const MINIMAL_DATA_COLLECTION = {
  userInfo: false,
  cookies: false,
  httpHeaders: false,
  httpBodies: [],
  urlQueryParams: false,
  databaseQueryData: false,
  stackFrameVariables: false,
  genAI: { inputs: false, outputs: false },
  graphQL: { document: false, variables: false },
  queues: false,
} as const;
