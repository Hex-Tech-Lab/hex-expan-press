import * as Sentry from "@sentry/nextjs";
import { paymentsRole } from "./src/lib/payments-role";
import { limitPublicReports } from "./src/lib/public-report-limit";
import { redactDownloadTokens } from "./src/lib/download-faults";
import { MINIMAL_DATA_COLLECTION } from "./src/lib/sentry-data-collection";

Sentry.init({
  dsn: process.env.SENTRY_DSN,
  // Real deployment environment; local runs (e.g. curl against next start) report "development".
  // Audit H7 (2026-12-19): the sandbox deployment is a Vercel production deployment too, so VERCEL_ENV alone files its events
  // under production. An explicit SENTRY_ENVIRONMENT (set to "sandbox" there) wins, and every event carries payments_role.
  environment: process.env.SENTRY_ENVIRONMENT?.trim() || process.env.VERCEL_ENV || "development",
  initialScope: { tags: { payments_role: paymentsRole() } },
  tracesSampleRate: 0.1,
  // The buyer's download token is in the request path. Error events and trace spans are sent separately, so both are masked.
  // The checkout and the download are public, so their repeated faults are held back first; nothing else is.
  beforeSend: (event) => redactDownloadTokens(limitPublicReports(event)),
  beforeSendSpan: redactDownloadTokens,
  // Sentry 11 replaced sendDefaultPii with dataCollection; collect nothing about the buyer.
  dataCollection: { ...MINIMAL_DATA_COLLECTION, httpBodies: [...MINIMAL_DATA_COLLECTION.httpBodies] },
});
