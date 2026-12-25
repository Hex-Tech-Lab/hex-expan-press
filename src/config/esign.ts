// B2B e-sign settings (creator onboarding documents). Tracked in git and part of the build, so every deploy has them.
// This file is B2B only. Payment (B2C) settings live in payments/src/settings_registry.ts and never read from here.
// Phase 1: Firma is the only e-sign provider and there is no fallback. Deploy-time env vars may override the
// primary and fallbacks (ESIGN_PRIMARY_PROVIDER, ESIGN_FALLBACKS); the values below are the defaults.
export const ESIGN_CONFIG = {
  primary: "firma",
  fallbacks: [] as string[],
  revenueSplitDocumentPath: "legal-docs/revenue_split_agreement_v0.4.pdf",
  // Budget (ms) for the terminal-reject audit insert on the e-sign webhook. The value is explicit here and reaches the route only
  // through the settings port (EnvSettingsAdapter -> EsignSettings.terminalRejectAuditTimeoutMs). Was payments.http_timeout_ms;
  // same value, now B2B-owned.
  terminal_reject_audit_timeout_ms: 5000,
  // How often the signer's legal name is read before the agreement is held back (ADR 0108 D3). A positive integer.
  signer_name_read_attempts: 3,
  // Firma HTTP deadlines (ms). An expired deadline is a transport outage (503), and the router then tries the next route. Creating
  // makes only a draft, which reaches nobody. Sending is asked again of Firma when its answer is lost, before it counts as failed.
  create_envelope_timeout_ms: 30_000,
  send_envelope_timeout_ms: 30_000,
  api_read_timeout_ms: 30_000,
  // How often Firma's own record is read when the outcome of a send is open, and the pause (ms) before each further read. One read
  // can come before Firma has marked the envelope as sent.
  send_check_attempts: 2,
  send_check_pause_ms: 2_000,
  // The longest envelope name Firma accepts, in characters. The title carries the signer's typed name, which has no limit of its own.
  envelope_name_max_chars: 255,
  storage_fetch_timeout_ms: 15_000,
  download_timeout_ms: 30_000,
  // Oldest (or most future) Firma webhook signature timestamp accepted, in seconds. Firma documents 5 minutes and signs every
  // retry again with a fresh timestamp, so an honest retry is never too old.
  webhook_signature_tolerance_seconds: 300,
  // How long (ms) an e-sign provider that had a provider-wide outage stays out of rotation for every creator. The e-sign router
  // passes it to MatrixRouter.markProviderDown; payment routing has its own window (PAYMENT_ROUTING.breaker_down_ms).
  breaker_down_ms: 15 * 60 * 1000,
} as const;
