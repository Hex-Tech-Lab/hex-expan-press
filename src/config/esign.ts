// B2B e-sign settings (creator onboarding documents). Tracked in git and part of the build, so every deploy has them.
// This file is B2B only. Payment (B2C) settings live in payments/src/settings_registry.ts and never read from here.
// Phase 1: Firma is the only e-sign provider and there is no fallback. Deploy-time env vars may override the
// primary and fallbacks (ESIGN_PRIMARY_PROVIDER, ESIGN_FALLBACKS); the values below are the defaults.
export const ESIGN_CONFIG = {
  primary: "firma",
  fallbacks: [] as string[],
  revenueSplitDocumentPath: "legal-docs/revenue_split_agreement_v0.4.pdf",
  // Title of the creator agreement (ADR 0075). It names the Firma signing request and the creator consent card. The template file
  // keeps its name until counsel reviews the ownership clause (ADR 0075 holds the retitle).
  agreement_title: "Creator Publishing Agreement",
  // Budget for the terminal-reject audit insert on the e-sign webhook (was payments.http_timeout_ms; same value, now B2B-owned).
  terminal_reject_audit_timeout_ms: 5000,
  // Firma HTTP deadlines (ms). The create-and-send deadline bounds the one call that is not idempotent. An expired deadline is a
  // transport outage (503), and the router then tries the next route. Firma may already have created and sent the envelope, so a
  // fallback must not be configured (ESIGN_FALLBACKS) until Firma's idempotency is confirmed. That is a deploy-time rule, not a
  // code guard (KYC action). Phase one has no fallback (fallbacks: []).
  create_envelope_timeout_ms: 30_000,
  api_read_timeout_ms: 30_000,
  storage_fetch_timeout_ms: 15_000,
  download_timeout_ms: 30_000,
  // Legal-name lookup (ADR 0072, D3): a failed read is retried up to this many attempts in total, with this pause between attempts.
  // When every attempt fails the creator sees "preparing your agreement" and no envelope is created with the email as the name.
  legal_name_lookup_attempts: 3,
  legal_name_lookup_retry_delay_ms: 250,
} as const;
