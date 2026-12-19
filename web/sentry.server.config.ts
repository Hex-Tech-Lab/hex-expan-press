import * as Sentry from "@sentry/nextjs";

Sentry.init({
  dsn: process.env.SENTRY_DSN,
  // Real deployment environment; local runs (e.g. curl against next start) report "development".
  // Audit H7 (2026-12-19): the sandbox deployment is a Vercel production deployment too, so VERCEL_ENV alone files its events
  // under production. An explicit SENTRY_ENVIRONMENT (set to "sandbox" there) wins, and every event carries payments_role.
  environment: process.env.SENTRY_ENVIRONMENT?.trim() || process.env.VERCEL_ENV || "development",
  initialScope: { tags: { payments_role: (process.env.PAYMENTS_SANDBOX_DATABASE_REF ?? "").trim() !== "" ? "sandbox" : "live" } },
  tracesSampleRate: 0.1,
  sendDefaultPii: false,
});
