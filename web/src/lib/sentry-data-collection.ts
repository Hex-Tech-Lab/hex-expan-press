import type { init } from "@sentry/nextjs";

type DataCollection = NonNullable<NonNullable<Parameters<typeof init>[0]>["dataCollection"]>;
type Off<T> = false extends T ? false : T extends readonly unknown[] ? readonly [] : { readonly [K in keyof T]-?: false };
/** Every option of the installed SDK, switched off. The number of source lines around a stack frame is not data about a person. */
type EveryOption = { readonly [K in Exclude<keyof DataCollection, "frameContextLines">]-?: Off<NonNullable<DataCollection[K]>> };

/**
 * What the Sentry SDK may collect (Sentry 11 `dataCollection`). Sentry 11 removed `sendDefaultPii`, so the `false` the three
 * configs set was dropped silently and the SDK fell back to its defaults, which collect user info, cookies, headers, request and
 * response bodies, query strings and stack-frame variables. Checkout URLs and bodies carry a buyer's email address, so nothing
 * here is collected: events keep the error, its stack and the tags this code sets. Found while bringing the configs under the
 * web typecheck (audit H6, 2026-12-19).
 *
 * An option that is not named here is on by default, so EveryOption makes the typecheck fail when a Sentry upgrade adds one
 * (`mcp` came between 11.0 and 11.29).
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
  mcp: { inputs: false, outputs: false },
  graphQL: { document: false, variables: false },
  queues: false,
} as const satisfies EveryOption;
