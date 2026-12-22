import * as Sentry from "@sentry/nextjs";
import { redactDownloadTokens } from "./src/lib/download-faults";

Sentry.init({
  dsn: process.env.SENTRY_DSN,
  // Real deployment environment; local runs (e.g. curl against next start) report "development".
  environment: process.env.VERCEL_ENV ?? "development",
  tracesSampleRate: 0.1,
  // The buyer's download token is in the request path. Error events and trace spans are sent separately, so both are masked.
  beforeSend: redactDownloadTokens,
  beforeSendSpan: redactDownloadTokens,
});
