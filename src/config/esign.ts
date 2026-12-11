// B2B e-sign settings (creator onboarding documents). Tracked in git and part of the build, so every deploy has them.
// This file is B2B only. Payment (B2C) settings live in payments/src/settings_registry.ts and never read from here.
// Phase 1: Firma is the only e-sign provider and there is no fallback. Deploy-time env vars may override the
// primary and fallbacks (ESIGN_PRIMARY_PROVIDER, ESIGN_FALLBACKS); the values below are the defaults.
export const ESIGN_CONFIG = {
  primary: "firma",
  fallbacks: [] as string[],
  revenueSplitDocumentPath: "legal-docs/revenue_split_agreement_v0.4.pdf",
  // Budget for the terminal-reject audit insert on the e-sign webhook (was payments.http_timeout_ms; same value, now B2B-owned).
  terminal_reject_audit_timeout_ms: 5000,
  // Firma HTTP deadlines (ms). The create-and-send deadline bounds the one call that is not idempotent: an expired deadline is a
  // transport outage (503), so the router moves on, and a late response is never parsed into a second envelope.
  create_envelope_timeout_ms: 30_000,
  api_read_timeout_ms: 30_000,
  storage_fetch_timeout_ms: 15_000,
  download_timeout_ms: 30_000,
} as const;
