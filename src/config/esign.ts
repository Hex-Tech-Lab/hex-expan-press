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
} as const;
