import { siteOrigin } from "./site.ts";

// B2B e-sign settings (creator onboarding documents). Tracked in git and part of the build, so every deploy has them.
// This file is B2B only. Payment (B2C) settings live in payments/src/settings_registry.ts and never read from here.
// Phase 1: Firma is the only e-sign provider and there is no fallback. Deploy-time env vars may override the
// primary and fallbacks (ESIGN_PRIMARY_PROVIDER, ESIGN_FALLBACKS); the values below are the defaults.
export const ESIGN_CONFIG = {
  primary: "firma",
  // Where creators write with questions about their consents and agreement. Empty: the pages show the general support address. Set it only
  // once a test message has arrived there.
  questions_email: "" as string,
  fallbacks: [] as string[],
  // Budget (ms) for the terminal-reject audit insert on the e-sign webhook. The value is explicit here and reaches the route only
  // through the settings port (EnvSettingsAdapter -> EsignSettings.terminalRejectAuditTimeoutMs). Under the 5 seconds Firma waits.
  terminal_reject_audit_timeout_ms: 3_500,
  // How often the signer's legal name is read before the agreement is held back (ADR 0108 D3). A positive integer.
  signer_name_read_attempts: 3,
  // Firma HTTP deadlines (ms). An expired deadline is a transport outage (503), and the router then tries the next route. Creating
  // makes only a draft, which reaches nobody. Sending is asked again of Firma when its answer is lost, before it counts as failed.
  create_envelope_timeout_ms: 30_000,
  send_envelope_timeout_ms: 30_000,
  api_read_timeout_ms: 30_000,
  // How long (hours) a creator can sign an agreement after it is made. Firma then lets it expire. For the same time a repeated request
  // opens that agreement again instead of sending another one, and Firma is asked about at most this
  // many unsigned ones, newest first. The records are read with a wider limit, because signed ones are among them.
  envelope_lifetime_hours: 168,
  reopen_check_limit: 3,
  reopen_read_limit: 20,
  // How often Firma's own record is read when the outcome of a send is open, and the pause (ms) before each further read. One read
  // can come before Firma has marked the envelope as sent.
  send_check_attempts: 2,
  send_check_pause_ms: 2_000,
  // The longest envelope name Firma accepts, in characters. The title carries the signer's typed name, which has no limit of its own.
  envelope_name_max_chars: 255,
  // Size of the signature box, in percent of the page. Firma's own size (25 x 5) is wider than the creator's column in the agreement,
  // which is 18.6 % wide. Measure again when the agreement's table changes.
  signature_box: { width: 16, height: 5 },
  storage_fetch_timeout_ms: 15_000,
  // The largest signed PDF, in bytes: the limit of the bucket "consents" (20261005000000_consents_storage_bucket.sql).
  signed_pdf_max_bytes: 20_971_520,
  download_timeout_ms: 30_000,
  // Oldest (or most future) Firma webhook signature timestamp accepted, in seconds. Firma documents 5 minutes and signs every
  // retry again with a fresh timestamp, so an honest retry is never too old.
  webhook_signature_tolerance_seconds: 300,
  // How long (ms) an e-sign provider that had a provider-wide outage stays out of rotation for every creator. The e-sign router
  // passes it to MatrixRouter.markProviderDown; payment routing has its own window (PAYMENT_ROUTING.breaker_down_ms).
  breaker_down_ms: 15 * 60 * 1000,
  // Evidence jobs (ADR 0115 step 5). Firma waits 5 seconds for an answer, so the webhook only queues the work, within this deadline (ms).
  queue_publish_timeout_ms: 3_500,
  // Hosted QStash address, stated here so that QSTASH_URL in an environment cannot send jobs to a development server.
  qstash_url: "https://qstash.upstash.io",
  // Repeats after a failed evidence job. QStash waits about 12 seconds, 2.5 minutes, 30 minutes and 6 hours between them.
  evidence_job_retries: 4,
  // Largest request the job routes read, in bytes. It is read before its signature can be checked. A job names one envelope.
  job_body_max_bytes: 262_144,
  // Daily check for finished envelopes whose message never arrived: how far back (days), envelopes per database page, and its time budget (ms). An
  // agreement can be signed for 7 days, so the window leaves 7 more days for the check itself to succeed.
  // The budget is checked before each envelope, so a run can pass it by one provider read and one publish. A run that ends at its budget
  // is reported and repeated; each run starts at another envelope, so none is always left out.
  reconcile_window_days: 14,
  reconcile_page_size: 100,
  reconcile_budget_ms: 120_000,
  // The same run then compares both copies of every signed agreement (ADR 0121), within this time (ms).
  // Both steps with their last open requests must fit into the route's maxDuration (a test adds them up).
  agreement_copies_budget_ms: 60_000,
  // Its QStash schedule (cron in UTC). scripts/ops/register-esign-reconcile-schedule.ts registers it.
  reconcile_cron: "30 1 * * *",
  reconcile_schedule_id: "esign-reconcile-daily",
} as const;

const JOB_PATHS = { complete: "/api/esign/complete", reconcile: "/api/esign/reconcile" } as const;

/** The full address of a job route. QStash signs it, so publishing and the signature check must use the same string. */
export function esignJobUrl(job: keyof typeof JOB_PATHS): string {
  return new URL(JOB_PATHS[job], siteOrigin()).toString();
}
