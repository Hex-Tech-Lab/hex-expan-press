import * as Sentry from "@sentry/nextjs";
import { MINIMAL_DATA_COLLECTION } from "./src/lib/sentry-data-collection";

Sentry.init({
  dsn: process.env.SENTRY_DSN,
  // Real deployment environment; local runs (e.g. curl against next start) report "development".
  environment: process.env.VERCEL_ENV ?? "development",
  tracesSampleRate: 0.1,
  // Sentry 11 replaced sendDefaultPii with dataCollection; collect nothing about the buyer.
  dataCollection: { ...MINIMAL_DATA_COLLECTION, httpBodies: [...MINIMAL_DATA_COLLECTION.httpBodies] },
});
