import * as Sentry from "@sentry/nextjs";
import { redactDownloadTokens } from "./src/lib/download-faults";
import { MINIMAL_DATA_COLLECTION } from "./src/lib/sentry-data-collection";

Sentry.init({
  dsn: process.env.NEXT_PUBLIC_SENTRY_DSN,
  // Real deployment environment (production / preview); local builds report "development"
  // so test traffic never lands in production alerts.
  // Audit H7 (2026-12-19): the sandbox deployment is a Vercel production deployment too, so VERCEL_ENV alone files its events
  // under production. An explicit NEXT_PUBLIC_SENTRY_ENVIRONMENT (set to "sandbox" there) wins.
  environment: process.env.NEXT_PUBLIC_SENTRY_ENVIRONMENT?.trim() || process.env.NEXT_PUBLIC_VERCEL_ENV || "development",
  // Vercel's Live feedback toolbar (injected only for logged-in team members) throws its own
  // errors; never report third-party toolbar code (HEX-EXPAN-PRESS-5).
  denyUrls: [/\/_next-live\//, /vercel\.live/],
  tracesSampleRate: 0.1,
  // Same masking as the server and edge configs.
  beforeSend: redactDownloadTokens,
  beforeSendSpan: redactDownloadTokens,
  // Wave 3: errors first, keep the footprint minimal (Sentry 11 replaced sendDefaultPii with dataCollection).
  dataCollection: { ...MINIMAL_DATA_COLLECTION, httpBodies: [...MINIMAL_DATA_COLLECTION.httpBodies] },
});
