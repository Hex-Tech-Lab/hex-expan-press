import * as Sentry from "@sentry/nextjs";
import { redactDownloadTokens } from "./src/lib/download-faults";

Sentry.init({
  dsn: process.env.NEXT_PUBLIC_SENTRY_DSN,
  // Real deployment environment (production / preview); local builds report "development"
  // so test traffic never lands in production alerts.
  environment: process.env.NEXT_PUBLIC_VERCEL_ENV ?? "development",
  // Vercel's Live feedback toolbar (injected only for logged-in team members) throws its own
  // errors; never report third-party toolbar code (HEX-EXPAN-PRESS-5).
  denyUrls: [/\/_next-live\//, /vercel\.live/],
  tracesSampleRate: 0.1,
  // Same masking as the server and edge configs.
  beforeSend: redactDownloadTokens,
  beforeSendSpan: redactDownloadTokens,
});
