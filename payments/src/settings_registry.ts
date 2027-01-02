// settings_registry.ts — loader for the data/settings/*.json settings registry
// (audit: data/intel/settings_registry_audit_2026-09-14.md; standing rule: nothing
// hard-coded, settings files only). Every accessor mirrors the committed registry file
// as an inline default, so the payments layer still runs standalone (repo-root cwd or a
// missing registry). A missing providers.json turns every provider OFF in every environment (fail closed).
// An unusable providers.json turns every provider OFF. The on/off rule is in applyLaunchSwitches.
import { existsSync, lstatSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PAYMENT_PROVIDER_SWITCHES } from "../config/routing.ts";
import { reportPaymentFault } from "./fault_reporter";
import { MIN_PLACEMENTS } from "./mark_limits";
import { PAY_HOST, PAY_TEST_HOST } from "../../web/src/lib/pay-hosts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CANDIDATE_DIRS = [
  path.join(process.cwd(), "data", "settings"), // repo-root run (scripts run from workdir root)
  path.join(HERE, "..", "..", "data", "settings"), // module-relative fallback (standalone)
];

type RegistryRead = { kind: "missing" } | { kind: "invalid" } | { kind: "ok"; data: Record<string, unknown> };

// A settings file may be delivered whole as an environment variable, EXPAN_SETTINGS_<NAME> (for example EXPAN_SETTINGS_GLOBAL for
// global.json). A deployment can supply a settings file this way without committing it to git. Parser error text is never
// reported, because it can echo part of the settings into Sentry.
function readRegistryEnv(name: string): RegistryRead | undefined {
  const envName = `EXPAN_SETTINGS_${name.replace(/\.json$/, "").toUpperCase()}`;
  const raw = process.env[envName];
  if (raw === undefined) return undefined;
  if (raw.trim() === "") {
    // A blank source the operator set is dropped, so it is an error in production (missingSettingsLevel), not a quiet warning.
    registryFault(`${envName} is set but blank — ignored; the disk file applies, and with no disk file every provider is OFF`, missingSettingsLevel(), "env_blank");
    return undefined;
  }
  // The normal state of both sites, so it is only logged. A copy on the disk is reported, because someone may expect it to count.
  if (CANDIDATE_DIRS.some((dir) => existsSync(path.join(dir, name)))) {
    registryFault(`${envName} supplies ${name}; the copy on the disk is ignored`, "warning", "env_source_used");
  } else {
    console.warn(`[settings_registry] ${envName} supplies ${name}`); // stderr: scripts print their result on stdout
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    // The error's name is reported (for example SyntaxError); its message is not, because it can echo part of the settings.
    const errName = err instanceof Error ? err.name : "unknown error";
    registryFault(`${envName} is not valid JSON (${errName}) — not applied`, "error", "env_invalid_json");
    return { kind: "invalid" };
  }
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    return { kind: "ok", data: parsed as Record<string, unknown> };
  }
  registryFault(`${envName} is not a JSON object — not applied`, "error", "env_not_object");
  return { kind: "invalid" };
}

/** Production is VERCEL_ENV=production or NODE_ENV=production. It decides only whether a missing or blank settings source is reported as an
 *  error or a warning. A missing providers.json turns every provider OFF in every environment (see loadPaymentProviders). */
function isProductionRuntime(): boolean {
  return process.env.VERCEL_ENV === "production" || process.env.NODE_ENV === "production";
}

// In production a missing settings source is an error: the system must not run on inline defaults without a report.
function missingSettingsLevel(): "error" | "warning" {
  return isProductionRuntime() ? "error" : "warning";
}

/** True when a directory entry exists at p, even if its target is gone (a dangling symlink). */
function entryExists(candidatePath: string): boolean {
  // throwIfNoEntry: false returns undefined for an absent entry. Any other lstat error (for example EACCES on the parent) still throws,
  // so it is not hidden.
  return lstatSync(candidatePath, { throwIfNoEntry: false }) !== undefined;
}

/** Reads a settings file across candidate directories. If any candidate exists but cannot be
 *  parsed or is not a JSON object, it returns "invalid" (fail-closed: a corrupt primary must never
 *  fall back to a secondary copy). */
function readRegistryResult(name: string): RegistryRead {
  const fromEnv = readRegistryEnv(name);
  if (fromEnv) return fromEnv;
  let sawInvalid = false;
  let firstOk: Record<string, unknown> | null = null;
  for (const dir of CANDIDATE_DIRS) {
    const candidatePath = path.join(dir, name);
    try {
      // One read, no existence probe: an existence check reports an unreadable file (EACCES, EIO) as missing, which would fail open.
      const parsed: unknown = JSON.parse(readFileSync(candidatePath, "utf8"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        if (!firstOk) {
          firstOk = parsed as Record<string, unknown>;
        }
        continue;
      }
      registryFault(`${candidatePath} is not a JSON object — skipped`, "error", "file_not_object");
      sawInvalid = true;
    } catch (err) {
      // A missing file (ENOENT) or a path through a non-directory (ENOTDIR) is not a fault: the next candidate is tried.
      // Any other read error means the file is there but unusable (EACCES, EIO, EISDIR), so it fails closed like a corrupt file.
      const code = typeof err === "object" && err !== null ? (err as NodeJS.ErrnoException).code : undefined;
      // A dangling symlink also reports ENOENT, and its entry exists: that is an unusable file, not a missing one.
      if (code === "ENOTDIR" || (code === "ENOENT" && !entryExists(candidatePath))) continue;
      // Report the error name and the path only: a parser message can echo part of the file, and the file holds route tokens.
      // The error code (EACCES, EISDIR, ...) names the real cause; a parse failure has no code, so its name is used.
      const cause = err instanceof Error ? (code ?? err.name) : "non-Error";
      registryFault(`${candidatePath} unreadable/invalid JSON — skipped (${cause})`, "error", "file_unreadable");
      sawInvalid = true;
    }
  }
  if (sawInvalid) return { kind: "invalid" };
  if (firstOk) return { kind: "ok", data: firstOk };
  return { kind: "missing" };
}

function readRegistryFile(name: string): Record<string, unknown> | undefined {
  const r = readRegistryResult(name);
  return r.kind === "ok" ? r.data : undefined;
}

function faultFallback(file: string, why: string): void {
  // Error level, for a section that is in use with its inline fallbacks. Invalid values present in the file are reported, grouped
  // by section. A key the file omits takes its inline default with no report. An env var source names itself (file
  // "env ADMIN_USER_IDS"), so the directories searched for files are not listed for it.
  const where = file.startsWith("env ") ? "" : ` (looked in: ${CANDIDATE_DIRS.join(", ")})`;
  reportPaymentFault(new Error(`${file} ${why} — inline fallbacks in effect${where}`), {
    area: "settings_registry.providers",
    level: "error",
    tags: { path: "fallback_in_effect", file },
  });
}

/** A section that is present but not a JSON object (a string, number, boolean or array) falls back to its defaults and is
 *  reported as an error (faultFallback). An absent section (undefined or null) falls back silently, as before. */
function sectionFallback<T>(name: string, raw: unknown, defaults: T): T {
  if (raw !== undefined && raw !== null) faultFallback("global.json", `section ${name} is not an object`);
  return defaults;
}

/** A top-level section merged over its defaults. A present non-object value is reported and merges nothing; an absent
 *  section merges nothing and is silent. */
export function sectionOverlay(name: string, raw: unknown): Record<string, unknown> {
  return raw && typeof raw === "object" && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : sectionFallback(name, raw, {} as Record<string, unknown>);
}

/** Paddle.js overlay checkout on pay.expanpress.com (the buyer email step opens it). The two *_env fields are the NAMES of
 *  environment variables, never values. The client token and the environment are read on the server with these names, because
 *  a NEXT_PUBLIC_* value is only inlined into the client bundle when it is referenced by its literal name. */
export interface PaddleOverlaySettings {
  client_token_env: string;
  environment_env: string;
  theme: "light" | "dark";
  locale: string;
  /** customData key carrying the attribution reference. The webhook reads it as the sale's attribution id. */
  order_ref_key: string;
  /** customData key carrying the buyer's consent ("true" or "false"). Buyer-supplied: recorded on the order, never a trust decision. */
  buyer_consent_key: string;
}

export interface BrandCheckoutSettings {
  version: string;
  theme_mode: "light" | "dark";
  font_family: string;
  /** Font stack for transactional HTML email (buyer delivery). Email clients need system fonts, not web fonts. */
  email_font_stack: string;
  logo_url: string;
  logo_square_url: string;
  colors: {
    canvas: string;
    charcoal: string;
    peach: string;
    accent: string;
    button_primary: string;
    button_hover: string;
    button_text: string;
    border: string;
    /** Email card surface (white card on the canvas). */
    surface: string;
    /** Email secondary text (wordmark braces, body detail). */
    muted: string;
    /** Email footer text. */
    subtle: string;
  };
  button_border_radius_px: number;
}

export interface EmailRolesSettings {
  /** General customer support and creator portal assistance. */
  support: string;
  /** Refund requests, receipt questions, MoR dispute handling. */
  billing: string;
  /** GDPR, CCPA, DSAR, and statutory privacy requests. */
  privacy: string;
  /** Terms of service, DMCA, contract, and IP compliance. */
  legal: string;
  /** Outbound transactional sender display name and address. */
  sender: string;
  /** Alias kept in sync with `sender` for existing callers/tests. */
  from: string;
  reply_to: string;
  sending_domain: string;
  retryable_error_names: string[];
  /** Resend HTTP status for a concurrent request with the same idempotency key: the original may still be accepted, so the outcome is unconfirmed. */
  concurrent_request_status: number;
  /** Resend error name that goes with concurrent_request_status. */
  concurrent_request_error_name: string;
  /** Resend HTTP status for a definite refusal of the message itself (a validation error, in practice the buyer address).
   *  No retry can succeed, so the sale is answered 422 and quarantined, not retried. Config refusals (401, 403) stay retryable. */
  address_rejected_status: number;
}

// ---------------------------------------------------------------------------
// global.json — paths, endpoints, tool paths, server, shared defaults
// ---------------------------------------------------------------------------
export interface GlobalSettings {
  paths: { sales_ledger: string; reports_dir: string; cache_dir: string; env_file: string };
  endpoints: { openrouter_chat: string; openrouter_stt: string; voicecreator_api: string };
  tool_paths: { ffmpeg: string; ffprobe: string; typst_font_dirs: string[] };
  server: { bind_host: string; bind_port: number; max_body_bytes: number };
  user_agent: string;
  defaults: { currency: string };
  payments: {
    allowed_currencies: string[];
    webhook_tolerance_seconds: number;
    webhook_lock_ttl_seconds: number;
    webhook_lock_fence_ttl_seconds: number;
    webhook_lock_sale_prefix: string;
    webhook_lock_refund_prefix: string;
    webhook_lock_fence_suffix: string;
    http_timeout_ms: number; // webhook-internal call budget: Paddle customer-email lookup, the Whop exact-rate quote lookup, AND the 503 audit insert (must stay short)
    /** SDK retries for the Whop exact-rate quote lookup. 0: a failed lookup keeps the derived interval, and a retry only spends the webhook budget. */
    whop_quote_max_retries: number;
    /** Upper bound on the Whop exact-rate quote lookup, in ms. Capped by the remaining webhook budget as well. */
    whop_quote_timeout_ms: number;
    /** Webhook budget held back for the sale's own reads and writes (lock check, lookups, persist) before the Whop quote
     *  lookup may run. The lookup gets budget left minus this reserve. A tunable starting point; set from measured read times. */
    whop_quote_budget_reserve_ms: number;
    /** Upper bound, in ms, on the Whop calls that make a consent checkout: the read of the rail's plan or checkout configuration
     *  and the create of the new configuration (it carries the buyer's consent as metadata), which share this one deadline.
     *  No SDK retries. Past it the checkout answers 503 with Retry-After rather than drop the consent. */
    whop_checkout_timeout_ms: number;
    /** How long, in ms, one Whop consent checkout is shared by the buyers of the same product and rail. It carries nothing about the
     *  buyer. 0 makes a new one for every request, which lets repeated requests use up the Whop quota. */
    whop_consent_checkout_reuse_ms: number;
    /** How many Whop checkouts with a link source one server process keeps at a time. The source comes from the page address, so anyone
     *  can invent one; past this number a sale goes on without its source. 0 switches the source off for Whop. */
    whop_source_checkouts_max: number;
    /** How long, in ms, no checkout with only a link source is asked of Whop after one failed. Meanwhile buyers get the plain link at once,
     *  so an outage neither delays them nor adds calls. A ticked consent is carried meanwhile without the source. */
    whop_source_pause_ms: number;
    /** Upper bound, in ms, on each call a buyer waits on outside the webhook (audit H4, 2026-12-19): the checkout route's product,
     *  consents, house pin and rails reads; the download route's link and product reads, signed-URL creation and download log
     *  insert; and the proxy's session check plus auth refresh. Past it a route call is aborted and the buyer gets the route's
     *  existing 503 or 500 page, never a hang; the proxy stops waiting, reports once, and renders the page. */
    buyer_db_read_timeout_ms: number;
    /** One overall deadline per webhook request, in ms, counted from the request start. The sale write is never cut short;
     *  the buyer lookup, the download link and the receipt send get only what is left. Past it, delivery answers 503
     *  (Retry-After) and the provider's retry resends the stored receipt under the same idempotency key. Paddle answers
     *  within 5 s, so the default is 3000 (2 s headroom for cold start and the response). Set in the registry, not in code. */
    webhook_total_budget_ms: number;
    sync_http_timeout_ms: number; // operator CLI (sync_book_identity) calls to Supabase/Paddle, and the daily job's deletion of expired buyer data
    review_queue_page_size: number; // listManualReviewRefunds default page/limit
    /** Retry-After seconds sent on 503 webhook responses (in-flight AND generic 503 paths). */
    retry_after_seconds: number;
    /** Retry-After seconds on a 503 checkout response (no_active_rail: no usable payment rail; rail_misconfigured: the router
     *  picked a rail with no usable checkout_url). Fail closed, no provider label, no order written. */
    checkout_no_rail_retry_after_seconds: number;
    /** Retry-After seconds on a 503 checkout response (rails_unavailable) when the router's circuit breaker has every rail marked
     *  down (MatrixRouterUnavailableError). Fail closed, no provider label, no order written. */
    checkout_router_error_retry_after_seconds: number;
    /** Retry-After seconds on a 503 checkout response (lookup_unavailable) when the product or rails database read fails
     *  (a transient Supabase or network error). Fail closed, no provider label, no order written. */
    checkout_db_retry_after_seconds: number;
    /** Maximum characters of the buyer-supplied rail label written to the rail_changed (409) log line. The label is JSON-encoded
     *  the label is JSON-encoded, U+2028 and U+2029 are escaped, and the encoded text (quotes included) is cut to this length, so the logged value is bounded. JSON encoding escapes
     *  CR, LF and control characters; the route also escapes U+2028 and U+2029 (JSON leaves them raw), so the logged line is one line and its length is bounded. */
    rail_label_log_max_chars: number;
    /** Longest route segment kept as the Sentry tag for an unknown webhook route (web/app/api/billing/webhook/[route]). A longer
     *  segment is cut to this length. The route segment is attacker-controlled, so the cut keeps the tag bounded. */
    route_tag_max_chars: number;
    /** Most distinct unknown-route / unauthenticated-reject tags sent to Sentry per process (one event per tag, capped without
     *  eviction so neither memory nor Sentry volume can grow unbounded). The console line is written on every request. */
    unknown_route_sentry_max_tags: number;
    paddle:{ api_base: { production: string; sandbox: string }; js_cdn_url: string; overlay: PaddleOverlaySettings };
    /** Creem TEST mode is accepted only when this is true, creem_test_database_ref is non-empty,
     *  AND new URL(SUPABASE_URL).hostname equals `${creem_test_database_ref}.supabase.co`.
     *  Production has no global.json, so this stays false there. Test-only; see creem.adapter.ts. */
    creem_accept_test_mode: boolean;
    /** Project ref of the separate test database (branch) that test-mode Creem events may write to. Empty = refuse. */
    creem_test_database_ref: string;
    /** S2 (docs/specs/payment-environment-switches.md): sandbox sales may book. Set explicitly to true or false. No value is set in
     *  code: DEFAULT_GLOBAL omits this key. A key absent from the settings source (and not set in env) reads as OFF, refuses the
     *  booking, and is reported to Sentry at error level, naming the key (bookingAllowed). An invalid value is warned to the console
     *  (faultFallback) and read as absent. Per environment: env PAYMENTS_SANDBOX_CHECKOUT_ENABLED overrides it when set. Booking also
     *  needs the I1 identity check. */
    sandbox_checkout_enabled?: boolean;
    /** S3: live sales may book. Set explicitly to true or false; the founder sets it at launch (a founder decision). No value is set
     *  in code: DEFAULT_GLOBAL omits this key. An absent key reads as OFF, refuses the booking, and is reported to Sentry at error
     *  level, naming the key, as for S2. Env PAYMENTS_LIVE_BOOKING_ENABLED overrides it when set. Live booking does not depend on S2
     *  or the I1 identity check. */
    live_booking_enabled?: boolean;
    /** I1: project ref of the sandbox database that sandbox sales may write to. Empty = refuse. Must equal the ref parsed
     *  from SUPABASE_URL (new URL(SUPABASE_URL).hostname's first label). Env PAYMENTS_SANDBOX_DATABASE_REF overrides it when set. */
    sandbox_database_ref: string;
    /** ISO 3166-1 alpha-2 buyer country codes permitted at checkout while the buyer-country gate is on (launch: US + DC/territories). */
    allowed_buyer_countries: string[];
    /** Switch for the buyer-country gate. Off (false) lets buyers from any country reach checkout. The list above is kept so the
     *  gate can be switched back on without re-entering it. Founder decision 2026-12-17: default off. */
    buyer_country_gate_enabled: boolean;
    /** Switch for saving the buyer's email in public.sale_contacts (ADR-0067, Part 1). On since 2026-12-24 (founder): the privacy notice
     *  states how long the address is kept and the table exists in test and production. Off (false) makes zero calls to sale_contacts.
     *  A value that is not true or false is reported and means off. */
    sale_contacts_capture_enabled: boolean;
    /** Minutes a creator_terms row must already have been in force before the TS launch gate allows launch (ADR 0100 (private register)). */
    creator_terms_lead_minutes: number;
  };
  /** Buyer-facing storefront links, publisher name, card copy, and registry-driven asset paths. `b2c_landing_url` is the logo
   *  target on the thank-you page. `brand_name` is the publisher's name: a creator whose display name equals it is the house, and
   *  the page names it as publisher. `publisher_label` is not set separately; it always equals `brand_name` (one source).
   *  `thanks_path_template` is the thank-you page a checkout returns to ({handle} is replaced with the creator handle).
   *  `house_title_note` is the one-line note on a house title (creators.is_house): published by ExpanPress, no creator split. */
  storefront: {
    /** The legal seller named on checkout and the buyer legal pages. Change it here when the company name changes, for example to an LLC. */
    seller_name: string;
    /** Buyer-facing format name per release-file extension (lowercase, no dot). The file the buyer receives decides which one is shown. */
    format_labels: Record<string, string>;
    /** Shown when a product has no release file yet, or its extension has no label. */
    format_label_default: string;
    b2c_landing_url: string;
    brand_name: string;
    publisher_label: string;
    thanks_path_template: string;
    house_title_note: string;
    house_creator_bio: string;
    digital_pdf_kicker: string;
    sample_badge_label: string;
    show_non_live_samples: boolean;
    allowed_non_live_sample_modes: string[];
    coming_soon_badge: string;
    sample_preview_cta: string;
    browse_books_label: string;
    browse_books_path: string;
    /** `storefront.browse_books_enabled`: shows the "browse books" links on the B2B home (header top-right only; the hero link was removed).
     *  Off by default because the links expose how few titles exist. Re-enable once several creators and house books
     *  are live. If re-enabled, the header top-right is the founder-approved placement. */
    browse_books_enabled: boolean;
    /** `storefront.hide_empty_creator_hubs`: a creator hub with no visible storefront product (per isVisibleStorefrontProduct)
     *  returns 404 Not Found instead of an empty shelf. The house hub (creators.is_house) is never 404'd by this rule.
     *  false restores the empty-shelf render. */
    hide_empty_creator_hubs: boolean;
    always_show_buyer_legal: boolean;
    /** Buyer legal links (label and path) shown in the storefront footer and on the pay root page. Fixed copy and paths. */
    buyer_legal_links: ReadonlyArray<{ label: string; path: string }>;
    pay_root_kicker: string;
    pay_root_heading: string;
    pay_root_description: string;
    covers_base_path: string;
    previews_base_path: string;
    audio_base_path: string;
    book_assets: Record<
      string,
      {
        book_registry?: string;
        cover_image?: string | null;
        preview_pdf?: string | null;
        preview_audio_manifest?: string | null;
        is_sample?: boolean;
      }
    >;
    product_layout: StorefrontProductLayoutSettings;
  };
  /** Product-page PDF previewer tunables (PDF.js + StPageFlip). */
  book_preview: BookPreviewSettings;
  /** Creator handle policy (web/src/lib/handle-policy.ts). Set once at account creation; immutable after. */
  handles: { min_length: number; max_length: number; separator: string; reserved: string[]; profanity_whitelist: string[] };
  /** Product slug rule (ADR 0065): same shape as handles. Unique per creator (products_creator_id_slug_key);
   *  platform-wide products_slug_key was reverted and is dropped by supabase/migrations/20261117110000_products_slug_convergence.sql. */
product_slug: { min_length: number; max_length: number; separator: string };
  /** Sign-in email length ceiling (O5). 254 is the RFC 5321 address limit; zod's email check supplies the shape. */
  /** `typo_domains` is the list the buyer email step checks a typo against. A close miss is suggested, never applied silently. */
  email_address: { max_length: number; typo_domains: string[] };
  landing: { fallbacks: { title: string; creator: string }; disclaimers: string[]; disclaimer_required_terms: string[] };
  /** Admin API allowlist + pagination (admin audit-log route). */
  admin: {
    /** Supabase auth user ids permitted to call admin API routes. Empty => fail closed (403 for everyone). */
    admin_user_ids: string[];
    /** Default page size for admin audit-log listing. */
    audit_log_page_size: number;
  };
  /** Buyer delivery: download_events links, Dub short links, signed release URLs, delivery_sends kind. */
  delivery: {
    bucket: string;
    link_ttl_days: number;
    /** Days after purchase in which a buyer gets a full refund for any reason. Checkout reads it, and scripts/sync_legal_settings.ts writes it into the legal pages. */
    refund_window_days: number;
    signed_url_seconds: number;
    short_domain: string;
    send_kind: string;
    /** Age in seconds an operator's listStuckDeliveryClaims query uses by default. The webhook does not age-gate held claims: a held claim with no stored message is flagged at once. */
    stuck_claim_after_seconds: number;
    /** Most rows listStuckDeliveryClaims returns (oldest first). Bounds the operator reconcile query. */
    stuck_claim_list_limit: number;
    /** Look-back window (hours) for the operator's WEBHOOK_TERMINAL_REJECT listing in scripts/ops/stuck_report.ts. A reject older than the window drops off that report. */
    terminal_reject_lookback_hours: number;
    /** Most WEBHOOK_TERMINAL_REJECT rows stuck_report.ts lists (newest first). Bounds the operator read. */
    terminal_reject_list_limit: number;
    /** NAME of the env var holding the base64 32-byte AES-256-GCM key that encrypts a held claim's stored buyer email. */
    link_key_env: string;
    /** Key id written into each new encrypted claim message (envelope v2). A legacy v1 envelope is read as this id. */
    link_key_id: string;
    /** Origin of the buyer download link ({origin}/books/d/{token}). An https origin with no path. */
    download_origin: string;
    /**
     * When the stored-message change took effect (migration 20261118120000). A held claim created before this instant with no
     * stored message may have been sent without one, so it is flagged for manual reconciliation, never resent or re-minted.
     * A later value is the safe direction (more claims are flagged). Set it to the deploy time before deploying.
     */
    stored_message_since: string;
    /**
     * Oldest a held or unconfirmed claim may be and still resend its stored message under the same Resend idempotency key.
     * Resend keeps idempotency keys for 24 hours, so the loader caps this at 24: a later resend could be a second email.
     */
    stored_message_resend_max_age_hours: number;
    /** Buyer delivery promise shown in the consent line: the usual delay in minutes. */
    buyer_typical_minutes: number;
    /**
     * Buyer support promise shown in the consent line: after this many hours without the e-book, the buyer is asked to write to
     * the support address (email.reply_to), and support sends it by hand. Replaces the retired six-hour delivery promise.
     */
    buyer_support_after_hours: number;
    /** Checkout metadata key that carries the buyer's consent (true or false) on a provider whose checkout link documents metadata. */
    buyer_consent_metadata_key: string;
  };
  /** Transactional email & role routing (Resend). `sender`/`from` must be on `sending_domain` (DKIM-verified in Resend). */
  email: EmailRolesSettings;
  /** Versioned MoR checkout branding tokens (PROVIDER_CHECKOUT_BRANDING.md). */
  branding: BrandCheckoutSettings;
  /** Creator portal. release_link_seconds: how long a link to the release file works. release_file_timeout_ms: the longest wait for that
   *  link, and for reading the whole file before an approval is signed. A creator with more books than
   *  max_products_per_creator gets an error page, never a shortened list. */
  portal: { jwt_clock_skew_retry_delay_ms: number; release_link_seconds: number; release_file_timeout_ms: number; max_products_per_creator: number };
  consent: { text_version: string; evidence_path: { user_id_pattern: string; envelope_id_pattern: string } };
  /** Daily usage watch (scripts/ops/usage_watch.ts). Limits are the plan limits we are on (Vercel Hobby, Supabase Free org,
   *  Upstash pay-as-you-go); warn_ratio is the fraction of a limit at which the watch reports WARN and exits non-zero. */
  usage_watch: UsageWatchSettings;
  /** Buyer contact retention (payments/src/retention.ts). */
  retention: {
    /** Days a buyer's email (sale_contacts) is kept after the buyer's last purchase (or capture if later): for tax records, disputes and leaked copies. Never for marketing. */
    buyer_contact_days: number;
    /** Days after a refund or a dispute of a sale in which a buyer's request does not delete its data (scripts/ops/delete_buyer_data.ts). At most buyer_contact_days. */
    deletion_hold_days: number;
    /** Upstash QStash cron for the retention purge (evaluated in UTC). */
    purge_cron: string;
    /** Upstash QStash schedule id for the retention purge. */
    purge_schedule_id: string;
    /** Hosted QStash address the schedule is registered at, so QSTASH_URL in a shell cannot send it to a development server. */
    qstash_url: string;
  };
  /** The buyer's own marked copy (payments/src/buyer_mark.ts, ADR 0104). */
  watermark: {
    /** On: each buyer gets a marked copy, and a book that cannot be marked is not launched. Off: every buyer gets the same file. */
    enabled: boolean;
    /** Pages that carry the code. The last page and the page before it always do. */
    placement_count: number;
    /** Largest book that is marked, in MiB. The whole file is held in memory while it is marked. */
    max_source_mb: number;
    /** Written beside each code and raised by one when BUYER_MARK_KEY is replaced, so that a code found later is checked with the right key. */
    key_version: number;
    /** Longest time (ms) one run of the marking job may take. Under the function limit of the site. */
    job_budget_ms: number;
    /** How often QStash repeats a job that failed for a passing reason. */
    job_retries: number;
    /** Longest time (ms) the sale webhook waits for QStash to accept the job. The webhook's own deadline ends the wait sooner. */
    queue_publish_timeout_ms: number;
    /** A copy that is still not made after this many minutes is reported by the daily check. */
    pending_alert_minutes: number;
    /** Days the file of a buyer's copy is kept after the sale. Its row stays longer. */
    file_retention_days: number;
    /** Days a sale's row is kept after the sale. It outlives the copy, because a leaked file is compared with it. */
    row_retention_days: number;
  };
  /** Pre-baked preview narration settings for scripts/narrate_book_preview.ts (Voice Creator Pro Cloud API). */
  voice_narration: VoiceNarrationSettings;
}

export interface VoiceNarrationLexiconEntry {
  pattern: string;
  flags?: string;
  replacement: string;
}

export interface VoiceNarrationSettings {
  env_key_name: string;
  model: string;
  default_voice_id: string;
  default_voice_name: string;
  fallback_female_voice_id: string;
  fallback_female_voice_name: string;
  sample_rate_hz: number;
  mp3_bitrate_kbps: number;
  opus_codec: string;
  opus_bitrate_kbps: number;
  opus_vbr: "on" | "off" | "constrained";
  loudnorm_lufs: number;
  tempo: number;
  voice_tempos: Record<string, number>;
  master_filter: string;
  sentence_gap_ms: number;
  opening_statement_gap_ms: number;
  paragraph_gap_ms: number;
  section_gap_ms: number;
  page_lead_ms: number;
  page_tail_ms: number;
  silence_threshold_db: number;
  silence_pad_start_ms: number;
  silence_pad_end_ms: number;
  silence_fade_ms: number;
  lexicon: VoiceNarrationLexiconEntry[];
  poll_wait_seconds: number;
  max_poll_attempts: number;
  request_timeout_ms: number;
}

export interface StorefrontProductLayoutSettings {
  cover_max_width_px: number;
  cover_max_width_pct: number;
  gap_mobile_px: number;
  gap_desktop_px: number;
  preview_section_id: string;
  preview_cue_label: string;
  cue_bounce_distance_px: number;
  cue_bounce_duration_s: number;
  cue_bounce_repeat_delay_s: number;
}

export interface BookPreviewToolbarLabels {
  toolbar_aria_label: string;
  zoom_in: string;
  zoom_out: string;
  reset_zoom: string;
  go_to_page: string;
  go_to_page_submit: string;
  prev_page: string;
  next_page: string;
  navigation_aria_label: string;
  region_aria_label: string;
}

export interface BookPreviewReadAloudLabels {
  group_aria_label: string;
  play: string;
  pause: string;
  resume: string;
  stop: string;
  play_tooltip: string;
  pause_tooltip: string;
  resume_tooltip: string;
  stop_tooltip: string;
  usage_hint: string;
  play_text: string;
  pause_text: string;
  resume_text: string;
  stop_text: string;
  speed_aria_label: string;
  rate_suffix: string;
  finished_announcement: string;
  fallback_advisory_text: string;
  fallback_advisory_link_label: string;
  fallback_advisory_link_url: string;
}

export interface BookPreviewReadAloudVoiceSettings {
  /** Book language as a BCP 47 tag. Voices in this language rank first, then any voice sharing its primary subtag. */
  lang: string;
  /** Quality markers in priority order. A voice whose name contains an earlier marker ranks higher. */
  quality_markers: ReadonlyArray<string>;
  /** Preferred gender order. A voice with no recognised gender ranks after every listed gender. */
  gender_order: ReadonlyArray<"female" | "male">;
  /** Name tokens that identify a voice's gender. Browser voices expose no gender field. */
  female_name_hints: ReadonlyArray<string>;
  male_name_hints: ReadonlyArray<string>;
}

export interface BookPreviewReadAloudSettings {
  enabled: boolean;
  rates: ReadonlyArray<number>;
  default_rate: number;
  max_chunk_chars: number;
  /** Also highlight the word being spoken. Needs boundary events; voices without them keep the sentence highlight only. */
  highlight_words: boolean;
  /** On a page turn during playback, continue from the top of the newly visible page (true) or stop (false). */
  continue_on_page_turn: boolean;
  voice: BookPreviewReadAloudVoiceSettings;
  labels: BookPreviewReadAloudLabels;
}

export interface BookPreviewPageLandmarkLabels {
  front_cover: string;
  title_page: string;
  table_of_contents: string;
  part_opener: string;
  chapter_opener: string;
  back_cover: string;
}

export interface BookPreviewTextStructureSettings {
  line_y_tolerance: number;
  heading_scale_ratio: number;
  major_heading_scale_ratio: number;
  paragraph_gap_ratio: number;
  max_heading_chars: number;
  /** Strip standalone page/folio numbers living in the PDF bottom margin before building accessible blocks or narration chunks. */
  strip_margin_folios: boolean;
  /** Fraction of page height from bottom edge considered footer margin in PDF bottom-up coordinates (e.g. 0.085 = bottom 8.5%). */
  bottom_margin_ratio: number;
  /** Fallback PDF height (points) used when callers pass items without viewport height. */
  fallback_page_height_pt: number;
  /** Maximum scale ratio relative to median body height for a bottom-margin folio line. */
  folio_max_scale_ratio: number;
  /** Maximum digit count matched for standalone arabic footer folios (1..8). */
  folio_max_digits: number;
  /** Whether lowercase/uppercase roman numeral folios (e.g. "iii") in the bottom margin are stripped. */
  allow_roman_folios: boolean;
  /** Maximum length matched for standalone roman footer folios (1..16). */
  folio_roman_max_length: number;
  toggle_single: string;
  toggle_plural: string;
  page_label_prefix: string;
  page_landmarks: BookPreviewPageLandmarkLabels;
}

export interface BookPreviewSettings {
  pdf_worker_src: string;
  render_scale: number;
  max_preview_pages: number;
  page_width_px: number;
  page_height_px: number;
  min_width_px: number;
  max_width_px: number;
  min_height_px: number;
  max_height_px: number;
  flipping_time_ms: number;
  max_shadow_opacity: number;
  swipe_distance_px: number;
  /** Distance (px) outside the viewport at which the preview starts loading and stops when it is further away.
   *  The page-flip loop redraws every animation frame while mounted, so the book is mounted only near the viewport. */
  visibility_margin_px: number;
  /** Smallest change (px) in the flipbook container width that re-syncs the page-flip canvas.
   *  Filters sub-pixel ResizeObserver noise; any real layout change is above it. */
  resize_min_delta_px: number;
  show_cover: boolean;
  use_portrait: boolean;
  heading: string;
  subheading: string;
  /** Ordered zoom multipliers starting at 1 (default 100%, then 2 zoom-in levels). */
  zoom_levels: ReadonlyArray<number>;
  toolbar_labels: BookPreviewToolbarLabels;
  read_aloud: BookPreviewReadAloudSettings;
  text_structure: BookPreviewTextStructureSettings;
}

export interface UsageWatchSettings {
  warn_ratio: number;
  /** Per-request budget for every usage-watch HTTP or CLI call. */
  timeout_ms: number;
  endpoints: { supabase_api: string; upstash_api: string; vercel_cli: string };
  vercel: { team_id: string; max_pages: number; deployments_per_day: number; deployments_per_hour: number; fluid_active_cpu_hours: number };
  supabase: { db_size_bytes: number; egress_bytes: number; file_storage_bytes: number };
  upstash: { monthly_commands: number; monthly_bandwidth_bytes: number; memory_bytes: number };
}

/** The publisher name, one literal. storefront.brand_name and storefront.publisher_label both read it. */
const STOREFRONT_BRAND = "ExpanPress";

export const VOICE_NARRATION_LIMITS = {
  sample_rate_hz: { min: 16000, max: 48000 },
  mp3_bitrate_kbps: { min: 48, max: 320 },
  opus_bitrate_kbps: { min: 16, max: 192 },
  loudnorm_lufs: { min: -30, max: -5 },
  tempo: { min: 0.8, max: 1.4 },
  sentence_gap_ms: { min: 0, max: 2000 },
  opening_statement_gap_ms: { min: 0, max: 3000 },
  paragraph_gap_ms: { min: 0, max: 3000 },
  section_gap_ms: { min: 0, max: 5000 },
  page_lead_ms: { min: 0, max: 2000 },
  page_tail_ms: { min: 0, max: 2000 },
  silence_threshold_db: { min: -80, max: -20 },
  silence_pad_start_ms: { min: 0, max: 300 },
  silence_pad_end_ms: { min: 0, max: 500 },
  silence_fade_ms: { min: 0, max: 100 },
  lexicon_max_entries: 200,
  voice_tempos_max_entries: 100,
  poll_wait_seconds: { min: 1, max: 60 },
  max_poll_attempts: { min: 1, max: 30 },
  request_timeout_ms: { min: 5000, max: 180000 },
} as const;

type VoiceNarrationNumericKey = Exclude<
  keyof typeof VOICE_NARRATION_LIMITS,
  "lexicon_max_entries" | "voice_tempos_max_entries"
>;

export const DEFAULT_GLOBAL: GlobalSettings = {
  paths: {
    sales_ledger: "data/db/sales.jsonl",
    reports_dir: "data/db/reports",
    cache_dir: "data/cache",
    env_file: ".env",
  },
  endpoints: {
    openrouter_chat: "https://openrouter.ai/api/v1/chat/completions",
    openrouter_stt: "https://openrouter.ai/api/v1/audio/transcriptions",
    voicecreator_api: "https://api.vcp.name",
  },
  tool_paths: {
    ffmpeg: "~/.local/bin/ffmpeg",
    ffprobe: "~/.local/bin/ffprobe",
    typst_font_dirs: ["typst_prototype/fonts", "typst_prototype/fonts_variable"],
  },
  server: { bind_host: "127.0.0.1", bind_port: 8787, max_body_bytes: 262144 },
  user_agent:
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
  defaults: { currency: "USD" },
  payments: {
    allowed_currencies: ["USD"],
    webhook_tolerance_seconds: 300,
    webhook_lock_ttl_seconds: 300,
    // Lock/fence defaults live in DEFAULT_GLOBAL because data/ is gitignored and absent in production.
    webhook_lock_fence_ttl_seconds: 604800,
    webhook_lock_sale_prefix: "lock:sale:",
    webhook_lock_refund_prefix: "lock:refund:",
    webhook_lock_fence_suffix: ":fence",
    http_timeout_ms: 5000,
    whop_quote_max_retries: 0,
    whop_quote_timeout_ms: 1000,
    whop_quote_budget_reserve_ms: 1000,
    whop_checkout_timeout_ms: 3000,
    whop_consent_checkout_reuse_ms: 600_000,
    whop_source_checkouts_max: 50,
    whop_source_pause_ms: 30_000,
    buyer_db_read_timeout_ms: 3000,
    webhook_total_budget_ms: 3000,
    sync_http_timeout_ms: 30000,
    review_queue_page_size: 200,
    retry_after_seconds: 30,
    checkout_no_rail_retry_after_seconds: 30,
    checkout_router_error_retry_after_seconds: 30,
    checkout_db_retry_after_seconds: 30,
    rail_label_log_max_chars: 64,
    route_tag_max_chars: 64,
    unknown_route_sentry_max_tags: 256,
    creem_accept_test_mode: false,
    creem_test_database_ref: "",
    sandbox_database_ref: "",
    allowed_buyer_countries: ["US", "PR", "VI", "GU", "AS", "MP"],
    buyer_country_gate_enabled: false,
    sale_contacts_capture_enabled: true,
    creator_terms_lead_minutes: 60,
    paddle: {
      api_base: { production: "https://api.paddle.com", sandbox: "https://sandbox-api.paddle.com" },
      js_cdn_url: "https://cdn.paddle.com/paddle/v2/paddle.js",
      overlay: {
        client_token_env: "NEXT_PUBLIC_PADDLE_CLIENT_TOKEN",
        environment_env: "NEXT_PUBLIC_PADDLE_ENVIRONMENT",
        theme: "light",
        locale: "en",
        order_ref_key: "order_ref",
        buyer_consent_key: "buyer_consent",
      },
    },
  },
  // Home target for every buyer-side logo and home link (thank-you page, checkout). Absolute, so a buyer on
  // pay.expanpress.com also lands on the B2C landing, never on the B2B root. The B2C landing is /books on the main site.
  storefront: {
    b2c_landing_url: "https://expanpress.com/books",
    brand_name: STOREFRONT_BRAND,
    seller_name: STOREFRONT_BRAND,
    format_labels: {
      pdf: "PDF e-book",
      epub: "EPUB e-book",
      mp3: "MP3 audiobook",
      m4b: "M4B audiobook",
      zip: "Bundle (ZIP file)",
    },
    format_label_default: "Digital download",
    publisher_label: STOREFRONT_BRAND,
    thanks_path_template: "/books/{handle}/thanks",
    house_title_note: `House title. Published by ${STOREFRONT_BRAND}. No creator revenue split.`,
    // founder-approved 2026-11-20 (option A, may revisit before KYC)
    house_creator_bio: `${STOREFRONT_BRAND} is a done-for-you e-book publisher for creators in every field. Each book is built from the creator's own work, voice and experience. The titles on this page are published by ${STOREFRONT_BRAND} under its own name.`,
    digital_pdf_kicker: "DIGITAL PDF",
    sample_badge_label: "(Sample)",
    show_non_live_samples: true,
    allowed_non_live_sample_modes: ["gated"],
    coming_soon_badge: "Coming soon",
    sample_preview_cta: "Preview sample",
    browse_books_label: "Browse books",
    browse_books_path: "/books",
    browse_books_enabled: false,
    hide_empty_creator_hubs: true,
    always_show_buyer_legal: true,
    buyer_legal_links: [
      { label: "Privacy Policy", path: "/books/legal/privacy.html" },
      { label: "Terms of Sale", path: "/books/legal/terms.html" },
      { label: "Refund Policy", path: "/books/legal/refund-policy.html" },
    ],
    pay_root_kicker: "Secure checkout",
    pay_root_heading: "Digital book checkout",
    pay_root_description: "Secure digital book checkout. Browse published titles or review buyer legal policies below.",
    covers_base_path: "/books/covers",
    previews_base_path: "/books/previews",
    audio_base_path: "/books/audio",
    book_assets: {
      "500k_playbook": { book_registry: "books/duane.json" },
      sample_the_quiet_workshop: { book_registry: "books/sample_the_quiet_workshop.json" },
    },
    product_layout: {
      cover_max_width_px: 384,
      cover_max_width_pct: 36,
      gap_mobile_px: 24,
      gap_desktop_px: 56,
      preview_section_id: "book-preview",
      preview_cue_label: "Have a look inside",
      cue_bounce_distance_px: 5,
      cue_bounce_duration_s: 1.8,
      cue_bounce_repeat_delay_s: 0.4,
    },
  },
  book_preview: {
    pdf_worker_src: "/pdfjs/pdf.worker.min.mjs",
    render_scale: 2,
    max_preview_pages: 16,
    page_width_px: 400,
    page_height_px: 600,
    min_width_px: 260,
    max_width_px: 460,
    min_height_px: 390,
    max_height_px: 690,
    flipping_time_ms: 600,
    max_shadow_opacity: 0.25,
    swipe_distance_px: 30,
    visibility_margin_px: 200,
    resize_min_delta_px: 1,
    show_cover: true,
    use_portrait: true,
    heading: "Preview inside the book",
    subheading: "Turn pages to inspect the cover, Chapter 1, an interior chapter opener, and back cover.",
    zoom_levels: [1, 1.35, 1.75],
    toolbar_labels: {
      toolbar_aria_label: "Preview controls",
      zoom_in: "Zoom in",
      zoom_out: "Zoom out",
      reset_zoom: "Reset zoom",
      go_to_page: "Go to page",
      go_to_page_submit: "Go",
      prev_page: "Previous preview page",
      next_page: "Next preview page",
      navigation_aria_label: "Preview navigation for {title}",
      region_aria_label: "Interactive page-turning preview of {title}. Use Left and Right arrow keys or Prev and Next buttons to turn pages.",
    },
    read_aloud: {
      enabled: true,
      rates: [0.75, 1, 1.25, 1.5],
      default_rate: 1,
      max_chunk_chars: 180,
      highlight_words: false,
      continue_on_page_turn: true,
      voice: {
        lang: "en-US",
        // Edge neural ("Online (Natural)"), Chrome network ("Google"), Apple ("Enhanced"/"Premium"/"Siri"), then legacy SAPI.
        quality_markers: ["Online (Natural)", "Natural", "Google", "Neural", "Enhanced", "Premium", "Siri"],
        gender_order: ["female", "male"],
        female_name_hints: [
          "Aria", "Jenny", "Zira", "Ava", "Emma", "Michelle", "Ana", "Sonia", "Libby", "Maisie",
          "Allison", "Susan", "Karen", "Samantha", "Victoria", "Serena", "Moira", "Tessa", "female",
        ],
        male_name_hints: [
          "Guy", "Andrew", "Brian", "Christopher", "Eric", "Roger", "Steffan", "Ryan", "Thomas", "George",
          "Oliver", "Daniel", "David", "Mark", "Alex", "Fred", "Tom", "Aaron", "Arthur", "male",
        ],
      },
      labels: {
        group_aria_label: "Read aloud controls",
        play: "Read aloud: preview text",
        pause: "Pause reading aloud",
        resume: "Resume reading aloud",
        stop: "Stop reading aloud",
        play_tooltip: "Read aloud from your current place",
        pause_tooltip: "Pause reading aloud (keeps your place)",
        resume_tooltip: "Resume reading aloud from where you paused",
        stop_tooltip: "Stop reading aloud and reset to top of page",
        usage_hint:
          "Tip: Click any sentence below to read from there · Pause or turn pages to carry over · Stop resets to page top",
        play_text: "Read aloud",
        pause_text: "Pause",
        resume_text: "Resume",
        stop_text: "Stop",
        speed_aria_label: "Reading speed",
        rate_suffix: "×",
        finished_announcement: "Finished reading preview pages.",
        fallback_advisory_text:
          "The recorded narration could not be loaded or played, so your device's own, simpler voice is reading. If this keeps happening, an up-to-date browser may help.",
        fallback_advisory_link_label: "Browser upgrade options",
        fallback_advisory_link_url: "https://browsehappy.com/",
      },
    },
    text_structure: {
      line_y_tolerance: 2,
      heading_scale_ratio: 1.2,
      major_heading_scale_ratio: 1.45,
      paragraph_gap_ratio: 1.7,
      max_heading_chars: 120,
      strip_margin_folios: true,
      bottom_margin_ratio: 0.085,
      fallback_page_height_pt: 648,
      folio_max_scale_ratio: 1.5,
      folio_max_digits: 4,
      allow_roman_folios: true,
      folio_roman_max_length: 7,
      toggle_single: "Accessible text for visible preview page",
      toggle_plural: "Accessible text for visible preview pages",
      page_label_prefix: "Page",
      page_landmarks: {
        front_cover: "Front cover",
        title_page: "Title page",
        table_of_contents: "Table of contents",
        part_opener: "Part opener",
        chapter_opener: "Chapter opener",
        back_cover: "Back cover",
      },
    },
  },
  // Our handle rules, not a platform's (Instagram allows 1-30, Facebook requires 5). Reserved words are never assignable.
  handles: {
    min_length: 3,
    max_length: 30,
    // The only separator. Letters and digits between single separators; no leading, trailing or doubled separator.
    separator: "_",
    reserved: [
      "admin", "root", "support", "expanpress", "api", "books", "creator", "creators", "login", "signin",
      "signup", "thanks", "help", "legal", "privacy", "terms", "www", "official", "staff", "system",
    ],
    // Ordinary words that contain a blacklisted substring. Merged with the obscenity preset's own whitelist.
    profanity_whitelist: [
      "classic", "assess", "assessment", "assist", "assistant", "assume", "bass", "class", "glass", "grass", "pass", "passage",
    ],
  },
  // Product slug rule (ADR 0065). Same shape as handles. Unique per creator (products_creator_id_slug_key);
  // platform-wide products_slug_key was reverted and is dropped by supabase/migrations/20261117110000_products_slug_convergence.sql.
  product_slug: { min_length: 3, max_length: 30, separator: "_" },
  email_address: {
    max_length: 254,
    // US consumer mail domains (the plan is US sales only). Used by the buyer email typo check.
    typo_domains: [
      "gmail.com", "googlemail.com", "yahoo.com", "ymail.com", "outlook.com", "hotmail.com", "live.com", "msn.com",
      "icloud.com", "me.com", "aol.com", "comcast.net", "verizon.net", "att.net", "sbcglobal.net", "protonmail.com", "proton.me",
    ],
  },
  landing: {
    fallbacks: { title: "Product", creator: "the creator" },
    disclaimers: [
      "Educational and informational content only. Nothing in these publications is professional advice of any kind, including financial, legal, medical, or tax advice. See each publication's page for its full disclaimer.",
      "Digital products: all items are downloadable files; no physical items are shipped.",
    ],
    // Every disclaimer set (default or stored) must name each of these categories, or the default set is used.
    disclaimer_required_terms: ["financial", "legal", "medical", "tax"],
  },
  // Buyer delivery (download_events, delivery_sends). The bucket holds release files only, never review copies.
  delivery: {
    bucket: "release-files",
    link_ttl_days: 7,
    refund_window_days: 14,
    signed_url_seconds: 300,
    short_domain: "go.expanpress.com",
    // Default send_kind lives in DEFAULT_GLOBAL because data/ is gitignored and absent in production.
    send_kind: "buyer_receipt",
    // Above the email deadline (payments.http_timeout_ms) and the webhook lock TTL, so a live send is never reported stuck.
    stuck_claim_after_seconds: 900,
    stuck_claim_list_limit: 500,
    // Display window for the stuck_report terminal-reject section (30 days), not an acknowledgement: nothing marks a reject
    // as reconciled. A reject older than this is no longer listed, but stuck_report still exits 1 while one exists.
    terminal_reject_lookback_hours: 720,
    // Rows stuck_report lists. Reaching this cap prints an explicit line and the report exits 1. Validated at most 1000
    // (Supabase's default max rows): a larger limit would be truncated server-side, and the cap could then not be detected.
    terminal_reject_list_limit: 200,
    // Only the env var NAME is a setting; the key value never lives in the registry or the repo.
    link_key_env: "DELIVERY_LINK_KEY",
    // Key id for new encrypted claim messages. Bump it together with the key in link_key_env when the key is rotated.
    link_key_id: "k1",
    download_origin: "https://expanpress.com",
    // Cutover timestamp for migration 20261118120000_delivery_claim_link.sql.
    // NOTE: CCT must stamp the exact UTC deploy time at merge/deploy so pre-deploy held claims cannot be misclassified as post-cutover and resent twice.
    stored_message_since: "2026-11-19T05:00:00Z",
    // Resend keeps idempotency keys for 24 hours (email.ts). A shorter window only resends less often.
    stored_message_resend_max_age_hours: 24,
    // The buyer consent line promises a usual delay of 2 minutes, and a support route after 1 hour without the e-book.
    buyer_typical_minutes: 2,
    buyer_support_after_hours: 1,
    buyer_consent_metadata_key: "buyer_email_consent",
  },
  email: {
    support: "support@expanpress.com",
    billing: "billing@expanpress.com",
    privacy: "privacy@expanpress.com",
    legal: "legal@expanpress.com",
    // Our rule is a subdomain, so a complaint about our emails does not harm the main domain. EMAIL_FROM wins over it and is not held to the rule here.
    sender: "ExpanPress <delivery@mail.expanpress.com>",
    from: "ExpanPress <delivery@mail.expanpress.com>",
    reply_to: "support@expanpress.com", // has MX (registrar forwarding); the esign/ops subdomains do not
    sending_domain: "expanpress.com",
    retryable_error_names: [
      "rate_limit_exceeded",
      "application_error",
      "internal_server_error",
      "daily_quota_exceeded",
    ],
    concurrent_request_status: 409,
    concurrent_request_error_name: "concurrent_idempotent_requests",
    address_rejected_status: 422,
  },
  branding: {
    version: "2026-11-v1",
    theme_mode: "light",
    font_family: 'Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
    email_font_stack: "ui-sans-serif,system-ui,-apple-system,'Segoe UI',Roboto,Helvetica,Arial,sans-serif",
    logo_url: "https://expanpress.com/assets/expanpress-logo.svg",
    logo_square_url: "https://expanpress.com/assets/expanpress-logo.webp",
    colors: {
      canvas: "#F9F6F0",
      charcoal: "#181818",
      peach: "#FF9E80",
      accent: "#E8622C",
      button_primary: "#2A2A2A",
      button_hover: "#383838",
      button_text: "#FFFFFF",
      border: "#dcc7b4",
      surface: "#FFFFFF",
      muted: "#4b5563",
      subtle: "#6b7280",
    },
    button_border_radius_px: 24,
  },
  portal: { jwt_clock_skew_retry_delay_ms: 350, release_link_seconds: 3600, release_file_timeout_ms: 30_000, max_products_per_creator: 50 },
  admin: { admin_user_ids: [], audit_log_page_size: 50 },
  consent: {
    text_version: "v1.4",
    // Object-path rules for consent evidence (`<userId>/<envelopeId>.pdf`). Enforced before any upload.
    // Mirrors the DB CHECK on consents.evidence_path (lowercase UUID directory, bounded envelope name).
    evidence_path: {
      user_id_pattern: "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$",
      envelope_id_pattern: "^[A-Za-z0-9_-]{1,128}$",
    },
  },
  usage_watch: {
    warn_ratio: 0.8,
    timeout_ms: 20000,
    endpoints: { supabase_api: "https://api.supabase.com", upstash_api: "https://api.upstash.com", vercel_cli: "vercel" },
    // Vercel Hobby: 100 deployments/day (vercel.com/docs/plans/hobby), 100 per hour (vercel.com/docs/limits),
    // Fluid Active CPU 4 h/month (vercel.com/docs/functions/limitations). Hobby exposes no usage API; see usage_watch.ts.
    vercel: { team_id: "team_vgnBI2s3ynPBzQdOLqhGvBnK", max_pages: 10, deployments_per_day: 100, deployments_per_hour: 100, fluid_active_cpu_hours: 4 },
    // Supabase Free org: 500 MB database, 5 GB egress, 1 GB file storage (supabase.com/pricing).
    supabase: { db_size_bytes: 524288000, egress_bytes: 5368709120, file_storage_bytes: 1073741824 },
    // Upstash pay-as-you-go (no hard cap). monthly_commands is the 500K Free-tier quota kept as a spend trip-wire;
    // monthly_bandwidth is the 200 GB PAYG free bandwidth (upstash.com/pricing/redis); memory is the API db_memory_threshold (3 GB).
    upstash: { monthly_commands: 500000, monthly_bandwidth_bytes: 214748364800, memory_bytes: 3221225472 },
  },
  retention: {
    buyer_contact_days: 1_095,
    deletion_hold_days: 365,
    purge_cron: "0 1 * * *",
    purge_schedule_id: "retention-purge-buyer-data",
    qstash_url: "https://qstash.upstash.io",
  },
  watermark: {
    enabled: false,
    placement_count: 3,
    max_source_mb: 25,
    key_version: 1,
    job_budget_ms: 120_000,
    job_retries: 4,
    queue_publish_timeout_ms: 2_000,
    pending_alert_minutes: 60,
    file_retention_days: 365,
    row_retention_days: 1_095,
  },
  voice_narration: {
    env_key_name: "VOICECREATOR_API_KEY",
    model: "qwen3-tts",
    default_voice_id: "c9f39b88-235b-4c2a-851c-3734ce1203be",
    default_voice_name: "Walter - Calm documentary narrator",
    fallback_female_voice_id: "84394fa8-60a1-40d9-9a4e-f86738f6b12c",
    fallback_female_voice_name: "Maya - Upbeat tutorial creator",
    sample_rate_hz: 44100,
    mp3_bitrate_kbps: 96,
    opus_codec: "libopus",
    opus_bitrate_kbps: 32,
    opus_vbr: "on",
    loudnorm_lufs: -16,
    tempo: 1.0,
    voice_tempos: {
      "c9f39b88-235b-4c2a-851c-3734ce1203be": 1.18,
      "3e5cd61a-bacf-4fe3-94b9-751bd1597ae9": 1.0,
    },
    master_filter:
      "highpass=f=80,equalizer=f=160:t=q:w=1.2:g=2,equalizer=f=3200:t=q:w=1.4:g=2.5,acompressor=threshold=-20dB:ratio=2.2:attack=12:release=140",
    sentence_gap_ms: 220,
    opening_statement_gap_ms: 460,
    paragraph_gap_ms: 680,
    section_gap_ms: 1200,
    page_lead_ms: 120,
    page_tail_ms: 180,
    silence_threshold_db: -54,
    silence_pad_start_ms: 70,
    silence_pad_end_ms: 90,
    silence_fade_ms: 18,
    lexicon: [
      { pattern: "ExpanPress", flags: "gi", replacement: "Expan Press" },
      { pattern: "Elias", flags: "gi", replacement: "Ilaias" },
    ],
    poll_wait_seconds: 60,
    max_poll_attempts: 6,
    request_timeout_ms: 90000,
  },
};

// Bounds for the admin tunables (feature code must never hard-code them).
export const ADMIN_LIMITS = {
  audit_log_page_size: { min: 1, max: 500 },
  admin_user_ids: { max: 100 }, // sanity cap on allowlist size
} as const;

// Sign-in redirect hosts outside production (Argon F-11). The request host is trusted only when it
// is this project's own Vercel deployment (production alias, git-branch alias, or per-deployment
// host) or localhost. Production uses the canonical allowlist in web/app/creator/signin/actions.ts.
export const AUTH_REDIRECT_HOSTS = {
  preview_host_pattern: /^hex-expan-press(?:-git-[a-z0-9-]+|-[a-z0-9]+)?-techhypexps-projects\.vercel\.app$/,
  local_host_pattern: /^localhost(?::\d{1,5})?$/,
} as const;

// Named bounds for the payments tunables (lives in the registry module by design —
// feature code must never hard-code them). sync_http_timeout max 120000 keeps far
// clear of Node's 2147483647 timer limit.
export const PAYMENTS_LIMITS = {
  webhook_tolerance_seconds: { min: 60, max: 900 },
  webhook_lock_ttl_seconds: { min: 60, max: 3600 },
  webhook_lock_fence_ttl_seconds: { min: 300, max: 2592000 },
  http_timeout_ms: { min: 1000, max: 30000 },
  // Paddle needs an answer within 5 s; the max leaves 500 ms headroom. The default is 3000 (see GlobalSettings).
  webhook_total_budget_ms: { min: 1000, max: 4500 },
  // SDK retries for the Whop exact-rate quote lookup; 0 keeps a failed lookup from spending the webhook budget.
  // Held at 0 until the SDK's retry backoff is verified to honour the abort signal; a retry could otherwise run past the webhook budget.
  whop_quote_max_retries: { min: 0, max: 0 },
  whop_quote_timeout_ms: { min: 500, max: 2000 },
  // Up to the whole webhook budget: a reserve at or above the budget simply skips the quote lookup.
  whop_quote_budget_reserve_ms: { min: 0, max: 4500 },
  // A buyer waits on this call before the redirect, so it stays short; a failure refuses with Retry-After.
  whop_checkout_timeout_ms: { min: 500, max: 8000 },
  // At most an hour, so a change to the rail's plan or its redirect at Whop reaches consenting buyers the same hour.
  whop_consent_checkout_reuse_ms: { min: 0, max: 3_600_000 },
  whop_source_checkouts_max: { min: 0, max: 1000 },
  whop_source_pause_ms: { min: 0, max: 600_000 },
  // A buyer waits on each of these reads, so it stays short; a timeout answers the route's existing 503 or 500.
  buyer_db_read_timeout_ms: { min: 500, max: 10000 },
  sync_http_timeout_ms: { min: 1000, max: 120000 },
  review_queue_page_size: { min: 1, max: 1000 },
  retry_after_seconds: { min: 1, max: 600 },
  checkout_no_rail_retry_after_seconds: { min: 1, max: 600 },
  checkout_router_error_retry_after_seconds: { min: 1, max: 600 },
  checkout_db_retry_after_seconds: { min: 1, max: 600 },
  rail_label_log_max_chars: { min: 8, max: 512 },
  route_tag_max_chars: { min: 8, max: 512 },
  unknown_route_sentry_max_tags: { min: 1, max: 4096 },
  // Minutes a creator_terms row must already have been in force before the TS launch gate allows launch.
  creator_terms_lead_minutes: { min: 1, max: 1440 },
} as const;

function intInRange(value: unknown, min: number, max: number): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;
}

// Accepts only the exact canonical Paddle host after stripping trailing slashes.
// Rejects credentials, non-default port, any path/query/fragment — Bearer tokens
// must never be sent to another host.
function isCanonicalPaddleApiUrl(value: unknown, expected: string): value is string {
  if (typeof value !== "string") return false;
  const s = value.replace(/\/+$/, "");
  if (s !== expected) return false;
  try {
    const u = new URL(s);
    if (u.username || u.password || u.port || u.search || u.hash) return false;
    if (u.pathname !== "/" && u.pathname !== "") return false;
    return true;
  } catch (err) {
    reportPaymentFault(err, { area: "settings_registry.paddle", level: "warning", tags: { path: "paddle_api_url_not_canonical" } });
    return false;
  }
}

function isPaddleJsCdnUrl(value: unknown): value is string {
  return value === "https://cdn.paddle.com/paddle/v2/paddle.js";
}

// ISO 4217 codes our providers settle. Membership is explicit — shape checks
// ( /^[A-Z]{3}$/ ) accept nonsense like "ZZZ".
export const SUPPORTED_ISO_4217: ReadonlySet<string> = new Set([
  "USD", "EUR", "GBP", "CAD", "AUD", "NZD", "CHF", "SEK", "NOK", "DKK",
  "PLN", "CZK", "HUF", "JPY", "SGD", "HKD", "INR", "BRL", "MXN", "ZAR",
  "AED", "SAR", "EGP", "TRY", "KRW", "CNY", "ILS", "ARS", "COP", "CLP",
  "PHP", "THB", "TWD", "UAH", "RUB",
] as const);

/** Not reported here: every caller pushes a refused value into its section's fallbacks, and faultFallback reports that once, so
 *  one malformed value is one Sentry event (cubic P2, PR 175). */
function isHttpsUrl(value: unknown): value is string {
  return typeof value === "string" && value.startsWith("https://") && URL.canParse(value);
}

/** paddle.overlay: each value is checked against its own shape. An invalid value falls back to its default and is reported. */
/**
 * True when raw is an object and holds key, with the same `in` semantics the section loaders always used.
 * A scalar, null or undefined raw holds no keys, so it returns false instead of throwing a TypeError.
 */
function hasOwn(raw: unknown, key: string): boolean {
  return typeof raw === "object" && raw !== null && key in raw;
}

function loadPaddleOverlay(raw: Record<string, unknown> | undefined, fallbacks: string[]): PaddleOverlaySettings {
  const defaults = DEFAULT_GLOBAL.payments.paddle.overlay;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return sectionFallback("paddle.overlay", raw, defaults);
  const pick = <K extends keyof PaddleOverlaySettings>(key: K, valid: (v: unknown) => boolean): PaddleOverlaySettings[K] => {
    if (!hasOwn(raw, key)) return defaults[key];
    const candidate = raw[key];
    if (valid(candidate)) return candidate as PaddleOverlaySettings[K];
    fallbacks.push(`paddle.overlay.${key}`);
    return defaults[key];
  };
  const envName = (v: unknown): boolean => typeof v === "string" && /^[A-Z][A-Z0-9_]{0,63}$/.test(v);
  const keyName = (v: unknown): boolean => typeof v === "string" && /^[a-z][a-z0-9_]{0,63}$/.test(v);
  // paddle.adapter.ts reads these two with a meaning of their own: under either name a paid sale would be refused for good.
  const freeName = (v: unknown): boolean => keyName(v) && v !== "product_id" && v !== "email";
  let orderRefKey = pick("order_ref_key", freeName);
  // reference_id is the older name of the order reference: a consent sent under it would be read as the link source.
  let consentKey = pick("buyer_consent_key", (v) => freeName(v) && v !== "reference_id");
  // Both go into one object. With one name for both, the order reference would replace the buyer's consent.
  if (orderRefKey === consentKey) {
    fallbacks.push("paddle.overlay.order_ref_key", "paddle.overlay.buyer_consent_key");
    orderRefKey = defaults.order_ref_key;
    consentKey = defaults.buyer_consent_key;
  }
  return {
    client_token_env: pick("client_token_env", envName),
    environment_env: pick("environment_env", envName),
    theme: pick("theme", (v) => v === "light" || v === "dark"),
    locale: pick("locale", (v) => typeof v === "string" && /^[a-z]{2}(-[A-Z]{2})?$/.test(v)),
    order_ref_key: orderRefKey,
    buyer_consent_key: consentKey,
  };
}

export function loadPaymentsSection(raw: Record<string, unknown> | undefined): GlobalSettings["payments"] {
  const defaults = DEFAULT_GLOBAL.payments;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return sectionFallback("payments", raw, defaults);
  const p = raw as Partial<GlobalSettings["payments"]> & Record<string, unknown>;
  // Nested objects get the same guard as the top-level sections: absent stays silent, a present non-object is reported.
  const paddle = sectionOverlay("paddle", p.paddle) as Partial<GlobalSettings["payments"]["paddle"]>;
  const apiBase = sectionOverlay("paddle.api_base", paddle.api_base) as Partial<GlobalSettings["payments"]["paddle"]["api_base"]>;
  const fallbacks: string[] = [];
  // Warn ONLY for keys explicitly present and invalid; omitted keys default silently.
  const num = (key: keyof typeof PAYMENTS_LIMITS): number => {
    if (!(key in p)) return defaults[key];
    const v = p[key];
    const { min, max } = PAYMENTS_LIMITS[key];
    if (intInRange(v, min, max)) return v;
    fallbacks.push(key);
    return defaults[key];
  };
  const webhookTolerance = num("webhook_tolerance_seconds");
  const webhookLockTtl = num("webhook_lock_ttl_seconds");
  const webhookLockFenceTtl = num("webhook_lock_fence_ttl_seconds");
  const keyToken = (key: "webhook_lock_sale_prefix" | "webhook_lock_refund_prefix" | "webhook_lock_fence_suffix"): string => {
    if (!(key in p)) return defaults[key];
    const v = p[key];
    if (typeof v === "string" && v.length > 0 && !/\s/.test(v)) return v;
    fallbacks.push(key);
    return defaults[key];
  };
  const webhookLockSalePrefix = keyToken("webhook_lock_sale_prefix");
  const webhookLockRefundPrefix = keyToken("webhook_lock_refund_prefix");
  const webhookLockFenceSuffix = keyToken("webhook_lock_fence_suffix");
  const httpTimeout = num("http_timeout_ms");
  const webhookTotalBudget = num("webhook_total_budget_ms");
  const whopQuoteMaxRetries = num("whop_quote_max_retries");
  const whopQuoteTimeoutMs = num("whop_quote_timeout_ms");
  const whopQuoteBudgetReserveMs = num("whop_quote_budget_reserve_ms");
  const whopCheckoutTimeoutMs = num("whop_checkout_timeout_ms");
  const whopConsentCheckoutReuseMs = num("whop_consent_checkout_reuse_ms");
  const whopSourceCheckoutsMax = num("whop_source_checkouts_max");
  const whopSourcePauseMs = num("whop_source_pause_ms");
  const buyerDbReadTimeoutMs = num("buyer_db_read_timeout_ms");
  const syncHttpTimeout = num("sync_http_timeout_ms");
  // Validate BEFORE the fallback warning below, so an invalid value is reported, not silently defaulted.
  const reviewQueuePageSize = num("review_queue_page_size");
  const retryAfterSeconds = num("retry_after_seconds");
  const checkoutNoRailRetryAfterSeconds = num("checkout_no_rail_retry_after_seconds");
  const checkoutRouterErrorRetryAfterSeconds = num("checkout_router_error_retry_after_seconds");
  const checkoutDbRetryAfterSeconds = num("checkout_db_retry_after_seconds");
  const railLabelLogMaxChars = num("rail_label_log_max_chars");
  const routeTagMaxChars = num("route_tag_max_chars");
  const unknownRouteSentryMaxTags = num("unknown_route_sentry_max_tags");
  const creatorTermsLeadMinutes = num("creator_terms_lead_minutes");
  const paddleUrl = (v: unknown, expected: string, label: string, validateAndNormalize: (x: unknown) => string | null): string => {
    const normalized = v === undefined ? null : validateAndNormalize(v);
    if (normalized !== null) return normalized;
    if (v !== undefined) fallbacks.push(label);
    return expected;
  };
  const apiProduction = paddleUrl(
    apiBase.production, defaults.paddle.api_base.production, "paddle.api_base.production",
    (x) => isCanonicalPaddleApiUrl(x, "https://api.paddle.com") ? (x as string).replace(/\/+$/, "") : null,
  );
  const apiSandbox = paddleUrl(
    apiBase.sandbox, defaults.paddle.api_base.sandbox, "paddle.api_base.sandbox",
    (x) => isCanonicalPaddleApiUrl(x, "https://sandbox-api.paddle.com") ? (x as string).replace(/\/+$/, "") : null,
  );
  const jsCdn = paddleUrl(paddle.js_cdn_url, defaults.paddle.js_cdn_url, "paddle.js_cdn_url", (x) => (isPaddleJsCdnUrl(x) ? (x as string) : null));
  const overlay = loadPaddleOverlay(paddle.overlay as Record<string, unknown> | undefined, fallbacks);
  let currencies = defaults.allowed_currencies;
  if (p.allowed_currencies !== undefined) {
    const list = Array.isArray(p.allowed_currencies)
      ? p.allowed_currencies.map(String)
      : null;
    if (list && list.length > 0 && list.every((c) => SUPPORTED_ISO_4217.has(c))) {
      currencies = list;
    } else {
      fallbacks.push("allowed_currencies");
    }
  }
  // No default in code: undefined until the source sets a valid boolean. bookingAllowed reads undefined as OFF and reports it.
  let sandboxCheckoutEnabled: boolean | undefined;
  if ("sandbox_checkout_enabled" in p) {
    if (typeof p.sandbox_checkout_enabled === "boolean") {
      sandboxCheckoutEnabled = p.sandbox_checkout_enabled;
    } else {
      fallbacks.push("sandbox_checkout_enabled");
    }
  }
  let liveBookingEnabled: boolean | undefined;
  if ("live_booking_enabled" in p) {
    if (typeof p.live_booking_enabled === "boolean") {
      liveBookingEnabled = p.live_booking_enabled;
    } else {
      fallbacks.push("live_booking_enabled");
    }
  }
  let sandboxDatabaseRef = defaults.sandbox_database_ref;
  if ("sandbox_database_ref" in p) {
    if (typeof p.sandbox_database_ref === "string") {
      sandboxDatabaseRef = p.sandbox_database_ref.trim();
    } else {
      fallbacks.push("sandbox_database_ref");
    }
  }
  let buyerCountryGateEnabled = defaults.buyer_country_gate_enabled;
  if (p.buyer_country_gate_enabled !== undefined) {
    if (typeof p.buyer_country_gate_enabled === "boolean") buyerCountryGateEnabled = p.buyer_country_gate_enabled;
    else fallbacks.push("buyer_country_gate_enabled");
  }
  let saleContactsCaptureEnabled = defaults.sale_contacts_capture_enabled;
  if (p.sale_contacts_capture_enabled !== undefined) {
    if (typeof p.sale_contacts_capture_enabled === "boolean") saleContactsCaptureEnabled = p.sale_contacts_capture_enabled;
    else {
      // Someone tried to set it. Personal data is not saved on a guess, so an unreadable value means off, not the default.
      saleContactsCaptureEnabled = false;
      fallbacks.push("sale_contacts_capture_enabled");
    }
  }
  let allowedBuyerCountries = defaults.allowed_buyer_countries;
  if (p.allowed_buyer_countries !== undefined) {
    const list = Array.isArray(p.allowed_buyer_countries)
      ? p.allowed_buyer_countries.map((c) => String(c).trim().toUpperCase())
      : null;
    if (list && list.length > 0 && list.every((c) => /^[A-Z]{2}$/.test(c))) {
      allowedBuyerCountries = list;
    } else {
      fallbacks.push("allowed_buyer_countries");
    }
  }
  if (fallbacks.length > 0) faultFallback("global.json", `invalid payments values for ${fallbacks.join(", ")}`);
  return {
    allowed_currencies: currencies,
    webhook_tolerance_seconds: webhookTolerance,
    webhook_lock_ttl_seconds: webhookLockTtl,
    webhook_lock_fence_ttl_seconds: webhookLockFenceTtl,
    webhook_lock_sale_prefix: webhookLockSalePrefix,
    webhook_lock_refund_prefix: webhookLockRefundPrefix,
    webhook_lock_fence_suffix: webhookLockFenceSuffix,
    http_timeout_ms: httpTimeout,
    webhook_total_budget_ms: webhookTotalBudget,
    whop_quote_max_retries: whopQuoteMaxRetries,
    whop_quote_timeout_ms: whopQuoteTimeoutMs,
    whop_quote_budget_reserve_ms: whopQuoteBudgetReserveMs,
    whop_checkout_timeout_ms: whopCheckoutTimeoutMs,
    whop_consent_checkout_reuse_ms: whopConsentCheckoutReuseMs,
    whop_source_checkouts_max: whopSourceCheckoutsMax,
    whop_source_pause_ms: whopSourcePauseMs,
    buyer_db_read_timeout_ms: buyerDbReadTimeoutMs,
    sync_http_timeout_ms: syncHttpTimeout,
    review_queue_page_size: reviewQueuePageSize,
    retry_after_seconds: retryAfterSeconds,
    checkout_no_rail_retry_after_seconds: checkoutNoRailRetryAfterSeconds,
    checkout_router_error_retry_after_seconds: checkoutRouterErrorRetryAfterSeconds,
    checkout_db_retry_after_seconds: checkoutDbRetryAfterSeconds,
    rail_label_log_max_chars: railLabelLogMaxChars,
    route_tag_max_chars: routeTagMaxChars,
    unknown_route_sentry_max_tags: unknownRouteSentryMaxTags,
    paddle:{ api_base: { production: apiProduction, sandbox: apiSandbox }, js_cdn_url: jsCdn, overlay },
    creem_accept_test_mode: p.creem_accept_test_mode === true,
    creem_test_database_ref: typeof p.creem_test_database_ref === "string" ? p.creem_test_database_ref.trim() : "",
    sandbox_checkout_enabled: sandboxCheckoutEnabled,
    live_booking_enabled: liveBookingEnabled,
    sandbox_database_ref: sandboxDatabaseRef,
    allowed_buyer_countries: allowedBuyerCountries,
    buyer_country_gate_enabled: buyerCountryGateEnabled,
    sale_contacts_capture_enabled: saleContactsCaptureEnabled,
    creator_terms_lead_minutes: creatorTermsLeadMinutes,
  };
}

/** True when the buyer-country gate refuses non-listed countries. Read by the checkout route, the pay-host proxy and the checkout helper. */
export function buyerCountryGateOn(payments: Pick<GlobalSettings["payments"], "buyer_country_gate_enabled"> = GLOBAL.payments): boolean {
  return payments.buyer_country_gate_enabled === true;
}

/** True when the webhook saves the buyer's email beside each sale in public.sale_contacts (ADR-0067, Part 1). */
export function saleContactsCaptureOn(payments: Pick<GlobalSettings["payments"], "sale_contacts_capture_enabled"> = GLOBAL.payments): boolean {
  return payments.sale_contacts_capture_enabled === true;
}

export const STOREFRONT_PRODUCT_LAYOUT_LIMITS = {
  cover_max_width_px: { min: 240, max: 600 },
  cover_max_width_pct: { min: 25, max: 50 },
  gap_mobile_px: { min: 8, max: 64 },
  gap_desktop_px: { min: 40, max: 72 },
  cue_bounce_distance_px: { min: 1, max: 16 },
  cue_bounce_duration_s: { min: 0.4, max: 5 },
  cue_bounce_repeat_delay_s: { min: 0, max: 5 },
} as const;

function loadStorefrontProductLayout(
  raw: unknown,
  fallbacks: string[],
): StorefrontProductLayoutSettings {
  const defaults = DEFAULT_GLOBAL.storefront.product_layout;
  if (raw === undefined) return defaults;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    fallbacks.push("product_layout");
    return defaults;
  }
  const layoutRaw = raw as Record<string, unknown>;
  const intField = (
    key: "cover_max_width_px" | "cover_max_width_pct" | "gap_mobile_px" | "gap_desktop_px" | "cue_bounce_distance_px",
  ): number => {
    if (!(key in layoutRaw)) return defaults[key];
    const { min, max } = STOREFRONT_PRODUCT_LAYOUT_LIMITS[key];
    if (intInRange(layoutRaw[key], min, max)) return layoutRaw[key];
    fallbacks.push(`product_layout.${key}`);
    return defaults[key];
  };
  const floatField = (key: "cue_bounce_duration_s" | "cue_bounce_repeat_delay_s"): number => {
    if (!(key in layoutRaw)) return defaults[key];
    const candidate = layoutRaw[key];
    const { min, max } = STOREFRONT_PRODUCT_LAYOUT_LIMITS[key];
    if (typeof candidate === "number" && Number.isFinite(candidate) && candidate >= min && candidate <= max) return candidate;
    fallbacks.push(`product_layout.${key}`);
    return defaults[key];
  };
  let previewSectionId = defaults.preview_section_id;
  if ("preview_section_id" in layoutRaw) {
    if (typeof layoutRaw.preview_section_id === "string" && /^[a-z][a-z0-9_-]{1,63}$/.test(layoutRaw.preview_section_id)) {
      previewSectionId = layoutRaw.preview_section_id;
    } else {
      fallbacks.push("product_layout.preview_section_id");
    }
  }
  let previewCueLabel = defaults.preview_cue_label;
  if ("preview_cue_label" in layoutRaw) {
    if (typeof layoutRaw.preview_cue_label === "string" && layoutRaw.preview_cue_label.trim() !== "") {
      previewCueLabel = layoutRaw.preview_cue_label.trim();
    } else {
      fallbacks.push("product_layout.preview_cue_label");
    }
  }
  return {
    cover_max_width_px: intField("cover_max_width_px"),
    cover_max_width_pct: intField("cover_max_width_pct"),
    gap_mobile_px: intField("gap_mobile_px"),
    gap_desktop_px: intField("gap_desktop_px"),
    preview_section_id: previewSectionId,
    preview_cue_label: previewCueLabel,
    cue_bounce_distance_px: intField("cue_bounce_distance_px"),
    cue_bounce_duration_s: floatField("cue_bounce_duration_s"),
    cue_bounce_repeat_delay_s: floatField("cue_bounce_repeat_delay_s"),
  };
}

/** storefront: validates b2c_landing_url, brand_name, thanks_path_template, house_title_note, card copy, sample listing flags,
 *  asset paths, and product_layout; falls back per key on invalid input. publisher_label is derived from brand_name (one source). */
export function loadStorefrontSection(raw: Record<string, unknown> | undefined): GlobalSettings["storefront"] {
  const defaults = DEFAULT_GLOBAL.storefront;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return sectionFallback("storefront", raw, defaults);
  const fallbacks: string[] = [];
  const strField = (
    key:
      | "digital_pdf_kicker"
      | "sample_badge_label"
      | "house_title_note"
      | "house_creator_bio"
      | "coming_soon_badge"
      | "sample_preview_cta"
      | "browse_books_label"
      | "pay_root_kicker"
      | "pay_root_heading"
      | "pay_root_description",
  ): string => {
    if (raw[key] === undefined) return defaults[key];
    const v = raw[key];
    if (typeof v === "string" && v.trim() !== "") return v.trim();
    fallbacks.push(key);
    return defaults[key];
  };
  let browseBooksPath = defaults.browse_books_path;
  if (hasOwn(raw, "browse_books_path")) {
    if (raw.browse_books_path === "/books" || isSafeBooksPrefix(raw.browse_books_path)) {
      browseBooksPath = raw.browse_books_path;
    } else {
      fallbacks.push("browse_books_path");
    }
  }
  let browseBooksEnabled = defaults.browse_books_enabled;
  if (hasOwn(raw, "browse_books_enabled")) {
    if (typeof raw.browse_books_enabled === "boolean") browseBooksEnabled = raw.browse_books_enabled;
    else fallbacks.push("browse_books_enabled");
  }
  let hideEmptyCreatorHubs = defaults.hide_empty_creator_hubs;
  if (hasOwn(raw, "hide_empty_creator_hubs")) {
    if (typeof raw.hide_empty_creator_hubs === "boolean") hideEmptyCreatorHubs = raw.hide_empty_creator_hubs;
    else fallbacks.push("hide_empty_creator_hubs");
  }
  let alwaysShowBuyerLegal = defaults.always_show_buyer_legal;
  if (hasOwn(raw, "always_show_buyer_legal")) {
    if (typeof raw.always_show_buyer_legal === "boolean") alwaysShowBuyerLegal = raw.always_show_buyer_legal;
    else fallbacks.push("always_show_buyer_legal");
  }
  let showNonLiveSamples = defaults.show_non_live_samples;
  if (hasOwn(raw, "show_non_live_samples")) {
    if (typeof raw.show_non_live_samples === "boolean") showNonLiveSamples = raw.show_non_live_samples;
    else fallbacks.push("show_non_live_samples");
  }
  const NON_LIVE_MODES = new Set(["gated", "sandbox", "paddle"]);
  let allowedNonLiveSampleModes = defaults.allowed_non_live_sample_modes;
  if (hasOwn(raw, "allowed_non_live_sample_modes")) {
    const rawModes = raw.allowed_non_live_sample_modes;
    if (
      Array.isArray(rawModes) &&
      rawModes.every((m) => typeof m === "string" && NON_LIVE_MODES.has(m.trim()))
    ) {
      allowedNonLiveSampleModes = Array.from(new Set(rawModes.map((m) => m.trim())));
    } else {
      fallbacks.push("allowed_non_live_sample_modes");
    }
  }
  // Validated once, so the refused value lands in fallbacks once and faultFallback reports it once (cubic P2, PR 170).
  const rawLanding = raw.b2c_landing_url;
  const b2cLandingValid = typeof rawLanding === "string" && isHttpsUrl(rawLanding);
  const b2cLanding = b2cLandingValid ? rawLanding : defaults.b2c_landing_url;
  if (raw.b2c_landing_url !== undefined && !b2cLandingValid) fallbacks.push("b2c_landing_url");
  const brandName =
    typeof raw.brand_name === "string" && raw.brand_name.trim() !== ""
      ? raw.brand_name.trim()
      : defaults.brand_name;
  if (raw.brand_name !== undefined && !(typeof raw.brand_name === "string" && raw.brand_name.trim() !== "")) {
    fallbacks.push("brand_name");
  }
  // Text that goes into static legal HTML and checkout: plain text only, so angle brackets and quotes are refused. The page sync escapes "&".
  const plainText = (v: unknown): v is string => typeof v === "string" && v.trim() !== "" && v.length <= 120 && !/[<>"]/.test(v);
  let sellerName = defaults.seller_name;
  if (raw.seller_name !== undefined) {
    if (plainText(raw.seller_name)) sellerName = raw.seller_name.trim();
    else fallbacks.push("seller_name");
  }
  let formatLabelDefault = defaults.format_label_default;
  if (raw.format_label_default !== undefined) {
    if (plainText(raw.format_label_default)) formatLabelDefault = raw.format_label_default.trim();
    else fallbacks.push("format_label_default");
  }
  const formatLabels: Record<string, string> = { ...defaults.format_labels };
  if (raw.format_labels !== undefined) {
    if (raw.format_labels && typeof raw.format_labels === "object" && !Array.isArray(raw.format_labels)) {
      for (const [ext, label] of Object.entries(raw.format_labels as Record<string, unknown>)) {
        if (/^[a-z0-9]{1,10}$/.test(ext) && plainText(label)) formatLabels[ext] = label.trim();
        else fallbacks.push(`format_labels.${ext}`);
      }
    } else {
      fallbacks.push("format_labels");
    }
  }
  const tplOk =
    typeof raw.thanks_path_template === "string" &&
    raw.thanks_path_template.startsWith("/") &&
    raw.thanks_path_template.includes("{handle}");
  const thanksTpl = tplOk ? (raw.thanks_path_template as string) : defaults.thanks_path_template;
  if (raw.thanks_path_template !== undefined && !tplOk) fallbacks.push("thanks_path_template");
  let coversBasePath = defaults.covers_base_path;
  if (hasOwn(raw, "covers_base_path")) {
    if (isSafeBooksPrefix(raw.covers_base_path)) coversBasePath = raw.covers_base_path;
    else fallbacks.push("covers_base_path");
  }
  let previewsBasePath = defaults.previews_base_path;
  if (hasOwn(raw, "previews_base_path")) {
    if (isSafeBooksPrefix(raw.previews_base_path)) previewsBasePath = raw.previews_base_path;
    else fallbacks.push("previews_base_path");
  }
  let audioBasePath = defaults.audio_base_path;
  if (hasOwn(raw, "audio_base_path")) {
    if (isSafeBooksPrefix(raw.audio_base_path)) audioBasePath = raw.audio_base_path;
    else fallbacks.push("audio_base_path");
  }
  let bookAssets = defaults.book_assets;
  if (hasOwn(raw, "book_assets")) {
    if (raw.book_assets && typeof raw.book_assets === "object" && !Array.isArray(raw.book_assets)) {
      const merged: GlobalSettings["storefront"]["book_assets"] = { ...defaults.book_assets };
      for (const [slug, entry] of Object.entries(raw.book_assets as Record<string, unknown>)) {
        if (!/^[a-z0-9_]+$/.test(slug) || !entry || typeof entry !== "object" || Array.isArray(entry)) {
          fallbacks.push(`book_assets.${slug}`);
          continue;
        }
        const e = entry as Record<string, unknown>;
        merged[slug] = {
          ...(typeof e.book_registry === "string" ? { book_registry: e.book_registry } : {}),
          ...(e.cover_image === null || typeof e.cover_image === "string" ? { cover_image: e.cover_image } : {}),
          ...(e.preview_pdf === null || typeof e.preview_pdf === "string" ? { preview_pdf: e.preview_pdf } : {}),
          ...(e.preview_audio_manifest === null || typeof e.preview_audio_manifest === "string"
            ? { preview_audio_manifest: e.preview_audio_manifest }
            : {}),
          ...(typeof e.is_sample === "boolean" ? { is_sample: e.is_sample } : {}),
        };
        // A recognised field with the wrong type is dropped above and named in the report. null counts as absent.
        for (const field of ["book_registry", "cover_image", "preview_pdf", "preview_audio_manifest", "is_sample"] as const) {
          if (e[field] !== undefined && e[field] !== null && !(field in merged[slug])) fallbacks.push(`book_assets.${slug}.${field}`);
        }
      }
      bookAssets = merged;
    } else {
      fallbacks.push("book_assets");
    }
  }
  const houseNote = strField("house_title_note");
  const productLayout = loadStorefrontProductLayout(raw.product_layout, fallbacks);
  if (fallbacks.length > 0) faultFallback("global.json", `invalid storefront values for ${fallbacks.join(", ")}`);
  return {
    b2c_landing_url: b2cLanding,
    brand_name: brandName,
    seller_name: sellerName,
    format_labels: formatLabels,
    format_label_default: formatLabelDefault,
    publisher_label: brandName,
    thanks_path_template: thanksTpl,
    house_title_note: houseNote,
    house_creator_bio: strField("house_creator_bio"),
    digital_pdf_kicker: strField("digital_pdf_kicker"),
    sample_badge_label: strField("sample_badge_label"),
    show_non_live_samples: showNonLiveSamples,
    allowed_non_live_sample_modes: allowedNonLiveSampleModes,
    coming_soon_badge: strField("coming_soon_badge"),
    sample_preview_cta: strField("sample_preview_cta"),
    browse_books_label: strField("browse_books_label"),
    browse_books_path: browseBooksPath,
    browse_books_enabled: browseBooksEnabled,
    hide_empty_creator_hubs: hideEmptyCreatorHubs,
    always_show_buyer_legal: alwaysShowBuyerLegal,
    // Fixed legal set (reviewed copy): not overridable from global.json, so the wording cannot drift from the defaults.
    buyer_legal_links: defaults.buyer_legal_links,
    pay_root_kicker: strField("pay_root_kicker"),
    pay_root_heading: strField("pay_root_heading"),
    pay_root_description: strField("pay_root_description"),
    covers_base_path: coversBasePath,
    previews_base_path: previewsBasePath,
    audio_base_path: audioBasePath,
    book_assets: bookAssets,
    product_layout: productLayout,
  };
}

/** landing: fallbacks keep the stored-or-default object as before. A stored disclaimers list is used only when it is non-empty
 *  text and names every required category; otherwise the default set wins, with a warning. */
export function loadLandingSection(raw: Record<string, unknown> | undefined): GlobalSettings["landing"] {
  const defaults = DEFAULT_GLOBAL.landing;
  if (raw !== undefined && raw !== null && (typeof raw !== "object" || Array.isArray(raw))) {
    return sectionFallback("landing", raw, defaults);
  }
  const required = defaults.disclaimer_required_terms;
  const candidate = raw?.disclaimers;
  const hasStrings =
    Array.isArray(candidate) &&
    candidate.length > 0 &&
    candidate.every((line) => typeof line === "string" && line.trim() !== "");
  // Check category-word presence against disclaimer_required_terms using tokenized lowercase words (no dynamic RegExp),
  // so legacy partial overrides (e.g. financial-only) fall back to the reviewed DEFAULT_GLOBAL.landing.disclaimers.
  const tokens = hasStrings ? new Set((candidate as string[]).join(" ").toLowerCase().match(/\b[a-z]+\b/g) ?? []) : null;
  const usable = Boolean(tokens && required.every((term) => tokens.has(term.toLowerCase())));
  if (candidate !== undefined && !usable) {
    faultFallback("global.json", `landing.disclaimers must be non-empty text naming every required category (${required.join(", ")})`);
  }
  // fallbacks is replaced wholesale when it is an object (no reader merges it). A string, number or array is not an object: it is
  // reported (sectionFallback) and the default object is used. An absent or null value falls back silently.
  const rawFallbacks = raw?.fallbacks;
  const landingFallbacks =
    rawFallbacks !== null && typeof rawFallbacks === "object" && !Array.isArray(rawFallbacks)
      ? (rawFallbacks as GlobalSettings["landing"]["fallbacks"])
      : sectionFallback("landing.fallbacks", rawFallbacks, defaults.fallbacks);
  return {
    fallbacks: landingFallbacks,
    disclaimers: usable ? (candidate as string[]) : defaults.disclaimers,
    disclaimer_required_terms: required,
  };
}

/** branding: validates version, theme_mode, font_family, logo URLs, hex colours, and button radius. */
export function loadBrandingSection(raw: Record<string, unknown> | undefined): BrandCheckoutSettings {
  const defaults = DEFAULT_GLOBAL.branding;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return sectionFallback("branding", raw, defaults);
  const fallbacks: string[] = [];
  const str = (value: unknown, fallback: string, key: string): string => {
    if (typeof value === "string" && value.trim() !== "") return value.trim();
    if (value !== undefined) fallbacks.push(key);
    return fallback;
  };
  const httpsVal = (value: unknown, fallback: string, key: string): string => {
    if (isHttpsUrl(value)) return value;
    if (value !== undefined) fallbacks.push(key);
    return fallback;
  };
  const isHex = (value: unknown): value is string => typeof value === "string" && /^#[0-9a-f]{6}$/i.test(value.trim());
  const rawColors = sectionOverlay("branding.colors", raw.colors);
  const hex = (key: keyof BrandCheckoutSettings["colors"]): string => {
    const candidate = rawColors[key];
    if (isHex(candidate)) return candidate.trim();
    if (candidate !== undefined) fallbacks.push(`colors.${key}`);
    return defaults.colors[key];
  };
  const themeMode =
    raw.theme_mode === "light" || raw.theme_mode === "dark"
      ? raw.theme_mode
      : (raw.theme_mode !== undefined && fallbacks.push("theme_mode"), defaults.theme_mode);
  const radius =
    intInRange(raw.button_border_radius_px, 0, 100)
      ? raw.button_border_radius_px
      : (raw.button_border_radius_px !== undefined && fallbacks.push("button_border_radius_px"), defaults.button_border_radius_px);
  // Built before the report: str, httpsVal and hex push into fallbacks as they run, so faultFallback must come after them.
  const branding: BrandCheckoutSettings = {
    version: str(raw.version, defaults.version, "version"),
    theme_mode: themeMode,
    font_family: str(raw.font_family, defaults.font_family, "font_family"),
    email_font_stack: str(raw.email_font_stack, defaults.email_font_stack, "email_font_stack"),
    logo_url: httpsVal(raw.logo_url, defaults.logo_url, "logo_url"),
    logo_square_url: httpsVal(raw.logo_square_url, defaults.logo_square_url, "logo_square_url"),
    colors: {
      canvas: hex("canvas"),
      charcoal: hex("charcoal"),
      peach: hex("peach"),
      accent: hex("accent"),
      button_primary: hex("button_primary"),
      button_hover: hex("button_hover"),
      button_text: hex("button_text"),
      border: hex("border"),
      surface: hex("surface"),
      muted: hex("muted"),
      subtle: hex("subtle"),
    },
    button_border_radius_px: radius,
  };
  if (fallbacks.length > 0) faultFallback("global.json", `invalid branding values for ${fallbacks.join(", ")}`);
  return branding;
}

export const VOICE_CREATOR_ALLOWED_ORIGINS = ["https://api.vcp.name"] as const;

function parseApprovedHttpsOrigin(candidate: unknown, allowedOrigins: readonly string[]): string | null {
  if (typeof candidate !== "string" || !URL.canParse(candidate)) return null;
  const url = new URL(candidate);
  const bare =
    url.protocol === "https:" &&
    allowedOrigins.includes(url.origin) &&
    url.username === "" &&
    url.password === "" &&
    (url.pathname === "/" || url.pathname === "") &&
    url.search === "" &&
    url.hash === "";
  return bare ? url.origin : null;
}

export function loadEndpointsSection(raw: unknown): GlobalSettings["endpoints"] {
  const defaults = DEFAULT_GLOBAL.endpoints;
  if (raw === undefined) return defaults;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    faultFallback("global.json", "invalid endpoints section (expected object)");
    return defaults;
  }
  const rec = raw as Record<string, unknown>;
  const fallbacks: string[] = [];
  const httpsEndpoint = (key: "openrouter_chat" | "openrouter_stt"): string => {
    if (!(key in rec)) return defaults[key];
    if (isHttpsUrl(rec[key])) return (rec[key] as string).trim();
    fallbacks.push(key);
    return defaults[key];
  };
  let voicecreatorApi = defaults.voicecreator_api;
  if ("voicecreator_api" in rec) {
    const approved = parseApprovedHttpsOrigin(rec.voicecreator_api, VOICE_CREATOR_ALLOWED_ORIGINS);
    if (approved) voicecreatorApi = approved;
    else fallbacks.push("voicecreator_api");
  }
  // Resolved before the report, so a refused OpenRouter endpoint is in fallbacks when faultFallback runs.
  const openrouterChat = httpsEndpoint("openrouter_chat");
  const openrouterStt = httpsEndpoint("openrouter_stt");
  if (fallbacks.length > 0) faultFallback("global.json", `invalid endpoints values for ${fallbacks.join(", ")}`);
  return {
    openrouter_chat: openrouterChat,
    openrouter_stt: openrouterStt,
    voicecreator_api: voicecreatorApi,
  };
}

function loadGlobal(): GlobalSettings {
  return loadGlobalFrom(readRegistryFile("global.json"));
}

/** Builds the settings from an already-parsed global.json (or undefined). Exported so the section wiring is testable
 *  without a file on disk; loadGlobal is the only production caller. */
export function loadGlobalFrom(raw: unknown): GlobalSettings {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    // A missing global.json is a warning outside production and an error in production (missingSettingsLevel). An invalid file is
    // reported as an error by readRegistryResult first (file_not_object or file_unreadable); this branch then reports the fallback
    // under file_missing. Env overrides (ADMIN_USER_IDS) must still apply.
    registryFault("global.json is missing or unusable: inline fallbacks in effect", missingSettingsLevel(), "file_missing");
    const payments = loadPaymentsSection(undefined);
    return {
      ...DEFAULT_GLOBAL,
      payments,
      // The env override and the sandbox check apply with no global.json too (audit H7).
      delivery: loadDeliverySection(undefined, payments.sandbox_database_ref),
      branding: loadBrandingSection(undefined),
      admin: loadAdminSection(undefined),
    };
  }
  const g = raw as Partial<GlobalSettings> & Record<string, unknown>;
  // Parsed once: delivery reads the sandbox ref from it, and a second parse would report every fallback twice.
  const payments = loadPaymentsSection(g.payments as Record<string, unknown> | undefined);
  return {
    ...DEFAULT_GLOBAL,
    ...g,
    paths: { ...DEFAULT_GLOBAL.paths, ...sectionOverlay("paths", g.paths) },
    endpoints: loadEndpointsSection(g.endpoints),
    tool_paths: { ...DEFAULT_GLOBAL.tool_paths, ...sectionOverlay("tool_paths", g.tool_paths) },
    server: { ...DEFAULT_GLOBAL.server, ...sectionOverlay("server", g.server) },
    defaults: { ...DEFAULT_GLOBAL.defaults, ...sectionOverlay("defaults", g.defaults) },
    payments,
    delivery: loadDeliverySection(g.delivery as Record<string, unknown> | undefined, payments.sandbox_database_ref),
    landing: loadLandingSection(g.landing as Record<string, unknown> | undefined),
    storefront: loadStorefrontSection(g.storefront as Record<string, unknown> | undefined),
    book_preview: loadBookPreviewSection(g.book_preview as Record<string, unknown> | undefined),
    handles: { ...DEFAULT_GLOBAL.handles, ...sectionOverlay("handles", g.handles) },
    product_slug: { ...DEFAULT_GLOBAL.product_slug, ...sectionOverlay("product_slug", g.product_slug) },
    email_address: loadEmailAddressSection(g.email_address as Record<string, unknown> | undefined),
    email: loadEmailSection(g.email as Record<string, unknown> | undefined),
    branding: loadBrandingSection(g.branding as Record<string, unknown> | undefined),
    portal: loadPortalSection(g.portal),
    admin: loadAdminSection(g.admin as Record<string, unknown> | undefined),
    consent: loadConsentSection(g.consent),
    usage_watch: loadUsageWatchSection(g.usage_watch as Record<string, unknown> | undefined),
    retention: loadRetentionSection(g.retention as Record<string, unknown> | undefined),
    watermark: loadWatermarkSection(g.watermark),
    voice_narration: loadVoiceNarrationSection(g.voice_narration as Record<string, unknown> | undefined),
  };
}

/** Bounds for the usage watch tunables. warn_ratio stays strictly between 0.5 and 0.99 so WARN can fire before a hard limit. */
export const USAGE_WATCH_LIMITS = {
  warn_ratio: { min: 0.5, max: 0.99 },
} as const;

/**
 * The only HTTPS origins usage watch may send an Authorization header to. Not a tunable: a registry override that names
 * any other host is refused at load time (the default is used), so a tampered settings file cannot receive the
 * Supabase or Upstash credentials. vercel_cli is a command name, not a URL, and is not listed here.
 */
export const USAGE_WATCH_ENDPOINT_ORIGINS = {
  supabase_api: "https://api.supabase.com",
  upstash_api: "https://api.upstash.com",
} as const;

/** Largest delay Node timers accept (setTimeout and AbortSignal.timeout clamp or misfire above it). */
const MAX_TIMER_MS = 2147483647;

/** Non-overridable invariant mirroring the DB CHECK on consents.evidence_path. The registry rules may only tighten this. */
export const CONSENT_EVIDENCE_SEGMENT_CONTRACT = {
  userId: /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
  envelopeId: /^[A-Za-z0-9_-]{1,128}$/,
} as const;

/** usage_watch: deep-merge over the defaults. Every number must be a finite positive value; a bad value falls back
 *  to its default (with a warning) instead of disabling the watch. */
export function loadUsageWatchSection(raw: Record<string, unknown> | undefined): UsageWatchSettings {
  const defaults = DEFAULT_GLOBAL.usage_watch;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return sectionFallback("usage_watch", raw, defaults);
  const fallbacks: string[] = [];
  const pick = (candidate: unknown, fallback: number, key: string, ok: (value: number) => boolean): number => {
    if (typeof candidate === "number" && Number.isFinite(candidate) && ok(candidate)) return candidate;
    if (candidate !== undefined) fallbacks.push(key);
    return fallback;
  };
  const positive = (value: number): boolean => value > 0;
  const sub = (name: "vercel" | "supabase" | "upstash"): Record<string, unknown> => sectionOverlay(`usage_watch.${name}`, raw[name]);
  const v = sub("vercel");
  const s = sub("supabase");
  const u = sub("upstash");
  const endpoints = sectionOverlay("usage_watch.endpoints", raw.endpoints);
  const str = (candidate: unknown, fallback: string, key: string): string => {
    if (typeof candidate === "string" && candidate.trim() !== "") return candidate;
    if (candidate !== undefined) fallbacks.push(key);
    return fallback;
  };
  // An HTTPS origin on the allowlist, with no userinfo and no path. Anything else falls back to the default.
  const allowedOrigin = (candidate: unknown, fallback: string, key: "supabase_api" | "upstash_api"): string => {
    if (candidate === undefined) return fallback;
    const allowed = USAGE_WATCH_ENDPOINT_ORIGINS[key];
    if (typeof candidate === "string") {
      try {
        const url = new URL(candidate);
        const bare = url.protocol === "https:" && url.origin === allowed && url.username === "" && url.password === "" && (url.pathname === "/" || url.pathname === "") && url.search === "" && url.hash === "";
        if (bare) return allowed;
      } catch (err) {
        // A candidate that is not a URL falls through to the fallback below. It is reported, never silent (rule 11).
        reportPaymentFault(err, { area: "settings_registry.origin", level: "warning", tags: { path: "origin_candidate_not_a_url" } });
      }
    }
    fallbacks.push(`endpoints.${key}`);
    return fallback;
  };
  // timeout_ms feeds AbortSignal.timeout and execFile: it must be an integer that Node timers accept.
  const timerMs = (candidate: unknown): boolean => Number.isSafeInteger(candidate) && (candidate as number) >= 1 && (candidate as number) <= MAX_TIMER_MS;
  const out: UsageWatchSettings = {
    warn_ratio: pick(raw.warn_ratio, defaults.warn_ratio, "warn_ratio", (value) => value >= USAGE_WATCH_LIMITS.warn_ratio.min && value <= USAGE_WATCH_LIMITS.warn_ratio.max),
    timeout_ms: pick(raw.timeout_ms, defaults.timeout_ms, "timeout_ms", timerMs),
    endpoints: {
      supabase_api: allowedOrigin(endpoints.supabase_api, defaults.endpoints.supabase_api, "supabase_api"),
      upstash_api: allowedOrigin(endpoints.upstash_api, defaults.endpoints.upstash_api, "upstash_api"),
      vercel_cli: str(endpoints.vercel_cli, defaults.endpoints.vercel_cli, "endpoints.vercel_cli"),
    },
    vercel: {
      team_id: str(v.team_id, defaults.vercel.team_id, "vercel.team_id"),
      max_pages: pick(v.max_pages, defaults.vercel.max_pages, "vercel.max_pages", positive),
      deployments_per_day: pick(v.deployments_per_day, defaults.vercel.deployments_per_day, "vercel.deployments_per_day", positive),
      deployments_per_hour: pick(v.deployments_per_hour, defaults.vercel.deployments_per_hour, "vercel.deployments_per_hour", positive),
      fluid_active_cpu_hours: pick(v.fluid_active_cpu_hours, defaults.vercel.fluid_active_cpu_hours, "vercel.fluid_active_cpu_hours", positive),
    },
    supabase: {
      db_size_bytes: pick(s.db_size_bytes, defaults.supabase.db_size_bytes, "supabase.db_size_bytes", positive),
      egress_bytes: pick(s.egress_bytes, defaults.supabase.egress_bytes, "supabase.egress_bytes", positive),
      file_storage_bytes: pick(s.file_storage_bytes, defaults.supabase.file_storage_bytes, "supabase.file_storage_bytes", positive),
    },
    upstash: {
      monthly_commands: pick(u.monthly_commands, defaults.upstash.monthly_commands, "upstash.monthly_commands", positive),
      monthly_bandwidth_bytes: pick(u.monthly_bandwidth_bytes, defaults.upstash.monthly_bandwidth_bytes, "upstash.monthly_bandwidth_bytes", positive),
      memory_bytes: pick(u.memory_bytes, defaults.upstash.memory_bytes, "upstash.memory_bytes", positive),
    },
  };
  if (fallbacks.length > 0) faultFallback("global.json", `invalid usage_watch values for ${fallbacks.join(", ")}`);
  return out;
}

/** consent: merged over its defaults. evidence_path is nested, so it gets the same guard as the top-level sections: a present
 *  non-object is reported and the default object is kept, and a partial object merges over the default keys. A present value that
 *  is not usable text is reported and falls back; null counts as absent. */
export function loadConsentSection(raw: unknown): GlobalSettings["consent"] {
  const defaults = DEFAULT_GLOBAL.consent;
  const consent = sectionOverlay("consent", raw);
  const evidence = sectionOverlay("consent.evidence_path", consent.evidence_path);
  const refused: string[] = [];
  const text = (name: string, value: unknown, fallback: string): string => {
    if (typeof value === "string" && value.trim().length > 0) return value;
    if (value !== undefined && value !== null) refused.push(name);
    return fallback;
  };
  const out = {
    ...defaults,
    ...consent,
    text_version: text("consent.text_version", consent.text_version, defaults.text_version),
    evidence_path: {
      ...defaults.evidence_path,
      ...evidence,
      user_id_pattern: text("consent.evidence_path.user_id_pattern", evidence.user_id_pattern, defaults.evidence_path.user_id_pattern),
      envelope_id_pattern: text(
        "consent.evidence_path.envelope_id_pattern",
        evidence.envelope_id_pattern,
        defaults.evidence_path.envelope_id_pattern,
      ),
    },
  };
  if (refused.length > 0) faultFallback("global.json", `${refused.join(", ")} must be non-empty text`);
  return out;
}

export function consentTextVersion(): string {
  const v = GLOBAL.consent?.text_version;
  return typeof v === "string" && v.trim().length > 0 ? v.trim() : DEFAULT_GLOBAL.consent.text_version;
}

/**
 * Compiled consent-evidence path rules. A missing or empty override falls back to the default; an override
 * that is not a valid regex throws, which fails closed (the caller refuses before any upload).
 */
export function consentEvidencePathRules(): { userId: RegExp; envelopeId: RegExp } {
  const configured = GLOBAL.consent?.evidence_path;
  const defaults = DEFAULT_GLOBAL.consent.evidence_path;
  const pick = (value: unknown, fallback: string): string => (typeof value === "string" && value.length > 0 ? value : fallback);
  return {
    userId: new RegExp(pick(configured?.user_id_pattern, defaults.user_id_pattern)),
    envelopeId: new RegExp(pick(configured?.envelope_id_pattern, defaults.envelope_id_pattern)),
  };
}

export const PORTAL_JWT_SKEW_LIMITS = { min: 250, max: 500 } as const;

/** admin section: shallow merge + validation. admin_user_ids must be an array of
 *  non-empty UUID-ish strings (shape-checked: hex/dash), bounded by ADMIN_LIMITS;
 *  audit_log_page_size clamps into its bounds. Env overrides:
 *  ADMIN_USER_IDS (comma-separated), ADMIN_AUDIT_LOG_PAGE_SIZE. */
export function loadAdminSection(raw: Record<string, unknown> | undefined): GlobalSettings["admin"] {
  const defaults = DEFAULT_GLOBAL.admin;
  // A scalar admin section is reported and read as empty, so the env overrides below still apply (env wins over the file).
  const r = sectionOverlay("admin", raw) as Partial<GlobalSettings["admin"]> & Record<string, unknown>;
  // Each refused value is reported against its real source: the env var that set it, or global.json (cubic P3, PR 175).
  const fallbacks: string[] = [];
  const envFallbacks: string[] = [];
  let userIds = defaults.admin_user_ids;
  // Env wins over global.json (production deploys no global.json; the env is the operator's override).
  // An empty / commas-only ADMIN_USER_IDS counts as unset, so it can't silently blank a file allowlist.
  const envIds = process.env.ADMIN_USER_IDS?.split(",").map((s) => s.trim()).filter((s) => s !== "");
  const rawIds = envIds && envIds.length > 0 ? envIds : r.admin_user_ids;
  if (rawIds !== undefined) {
    if (
      Array.isArray(rawIds)
      && rawIds.length <= ADMIN_LIMITS.admin_user_ids.max
      && rawIds.every((id) => typeof id === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id))
    ) {
      userIds = rawIds.map((id) => id.toLowerCase()); // Supabase auth ids are lowercase
    } else if (rawIds === envIds) {
      envFallbacks.push("ADMIN_USER_IDS");
    } else {
      fallbacks.push("admin_user_ids");
    }
  }
  let pageSize = defaults.audit_log_page_size;
  const sizeFromEnv = process.env.ADMIN_AUDIT_LOG_PAGE_SIZE !== undefined;
  const rawSize = sizeFromEnv ? Number(process.env.ADMIN_AUDIT_LOG_PAGE_SIZE) : r.audit_log_page_size;
  if (intInRange(rawSize, ADMIN_LIMITS.audit_log_page_size.min, ADMIN_LIMITS.audit_log_page_size.max)) {
    pageSize = rawSize;
  } else if (sizeFromEnv) {
    envFallbacks.push("ADMIN_AUDIT_LOG_PAGE_SIZE");
  } else if (rawSize !== undefined) {
    fallbacks.push("audit_log_page_size");
  }
  if (fallbacks.length > 0) faultFallback("global.json", `invalid admin values for ${fallbacks.join(", ")}`);
  if (envFallbacks.length > 0) faultFallback(`env ${envFallbacks.join(", ")}`, "invalid admin values");
  return { admin_user_ids: userIds, audit_log_page_size: pageSize };
}

/** The book list is read with one row more than the limit, and Supabase answers at most 1000 rows. */
const PORTAL_LIMITS = {
  release_link_seconds: { min: 60, max: 86_400 },
  release_file_timeout_ms: { min: 1_000, max: 60_000 },
  max_products_per_creator: { min: 1, max: 500 },
} as const;

/** portal: whole numbers within PORTAL_LIMITS; a refused value is reported and falls back. The clock-skew delay is clamped where it is read. */
export function loadPortalSection(raw: unknown): GlobalSettings["portal"] {
  const section = { ...DEFAULT_GLOBAL.portal, ...sectionOverlay("portal", raw) } as GlobalSettings["portal"];
  const refused: string[] = [];
  for (const key of Object.keys(PORTAL_LIMITS) as Array<keyof typeof PORTAL_LIMITS>) {
    if (intInRange(section[key], PORTAL_LIMITS[key].min, PORTAL_LIMITS[key].max)) continue;
    refused.push(key);
    section[key] = DEFAULT_GLOBAL.portal[key];
  }
  if (refused.length > 0) faultFallback("global.json", `invalid portal values for ${refused.join(", ")}`);
  return section;
}

/** Clamp a raw jwt_clock_skew_retry_delay_ms into [250,500]; non-finite/missing -> 350. */
export function clampJwtSkewDelay(v: unknown): number {
  if (typeof v !== "number" || !Number.isFinite(v)) return DEFAULT_GLOBAL.portal.jwt_clock_skew_retry_delay_ms;
  return Math.min(Math.max(v, PORTAL_JWT_SKEW_LIMITS.min), PORTAL_JWT_SKEW_LIMITS.max);
}

/** Clamped portal.jwt_clock_skew_retry_delay_ms from the loaded registry. */
export function jwtSkewRetryDelayMs(): number {
  return clampJwtSkewDelay(GLOBAL.portal?.jwt_clock_skew_retry_delay_ms);
}

/** Where the purge route file sits (web/app/api/privacy/retention-purge/route.ts). Not a setting: no other path has a handler. */
const RETENTION_PURGE_PATH = "/api/privacy/retention-purge";

/**
 * The full address of the purge route. QStash signs it, so the schedule and the signature check must use the same string. A sandbox site
 * without an address of its own gets none: it would register, or call, the purge of the live site.
 */
export function retentionPurgeUrl(): string {
  const origin = buyerLinkOrigin();
  if (origin === null) throw new Error("this sandbox deployment has no address of its own (set DELIVERY_DOWNLOAD_ORIGIN); the purge of the live site is not used");
  return `${origin}${RETENTION_PURGE_PATH}`;
}

const MARK_COPY_PATH = "/api/billing/mark-copy";

/**
 * The full address of the marking job (ADR 0104). QStash signs it, so the publisher and the signature check must use the same string.
 * Same rule as a buyer's link: a sandbox site without an address of its own never sends its job to the live site.
 */
export function markCopyUrl(): string {
  const origin = buyerLinkOrigin();
  if (origin === null) throw new Error("this sandbox deployment has no address of its own (set DELIVERY_DOWNLOAD_ORIGIN); no marking job is sent to the live site");
  return `${origin}${MARK_COPY_PATH}`;
}

/** Upper bound of the day counts for buyer data (100 years): fits the SQL integer parameter and keeps the cutoff a valid timestamp. */
export const RETENTION_MAX_DAYS = 36_500;
/** Five cron fields, with the optional CRON_TZ prefix QStash accepts. Shape only; QStash validates the ranges. */
const CRON_SHAPE = /^(?:CRON_TZ=\S+ +)?[\dA-Za-z*,/-]+(?: +[\dA-Za-z*,/-]+){4}$/;

/** A hosted QStash origin (the default one or a regional one). The token is sent here. */
const QSTASH_HOSTED = /^https:\/\/qstash(?:-[a-z0-9-]+)?\.upstash\.io$/;

/** Bounds of the watermark numbers. Below 3 pages, a buyer who drops the last two has a copy without a code. */
export const WATERMARK_LIMITS = {
  placement_count: { min: MIN_PLACEMENTS, max: 10 },
  max_source_mb: { min: 1, max: 100 },
  key_version: { min: 1, max: 1_000_000 },
  // Under the 300 s of the marking route. In the daily route other steps come first, so there the clean-up gets what they leave (endBy).
  job_budget_ms: { min: 10_000, max: 240_000 },
  job_retries: { min: 1, max: 5 },
  // At most the largest payments.webhook_total_budget_ms: the webhook waits for this.
  queue_publish_timeout_ms: { min: 500, max: 4_500 },
  pending_alert_minutes: { min: 5, max: 10_080 },
  file_retention_days: { min: 1, max: RETENTION_MAX_DAYS },
  row_retention_days: { min: 1, max: RETENTION_MAX_DAYS },
} as const;

/** watermark: a section that is there must say whether the mark is on. A value that is missing or not allowed is reported, and the committed one is used. */
export function loadWatermarkSection(raw: unknown): GlobalSettings["watermark"] {
  const defaults = DEFAULT_GLOBAL.watermark;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { ...sectionFallback("watermark", raw, defaults) };
  const record = raw as Record<string, unknown>;
  const out = { ...defaults };
  const fallbacks: string[] = [];
  if (typeof record.enabled === "boolean") out.enabled = record.enabled;
  else fallbacks.push("enabled");
  for (const key of Object.keys(WATERMARK_LIMITS) as (keyof typeof WATERMARK_LIMITS)[]) {
    const value = record[key];
    if (value === undefined) continue;
    if (intInRange(value, WATERMARK_LIMITS[key].min, WATERMARK_LIMITS[key].max)) out[key] = value;
    else fallbacks.push(key);
  }
  if (fallbacks.length > 0) faultFallback("global.json", `invalid watermark values for ${fallbacks.join(", ")}`);
  return out;
}

/** retention: bounded integer window, cron-shaped schedule and non-empty trimmed purge settings; invalid values report and fall back. */
export function loadRetentionSection(raw: Record<string, unknown> | undefined): GlobalSettings["retention"] {
  const defaults = DEFAULT_GLOBAL.retention;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return sectionFallback("retention", raw, defaults);
  }
  const record = raw as Record<string, unknown>;
  const fallbacks: string[] = [];
  const days = (key: "buyer_contact_days" | "deletion_hold_days"): number => {
    const v = record[key];
    if (v === undefined) return defaults[key];
    if (intInRange(v, 1, RETENTION_MAX_DAYS)) return v;
    fallbacks.push(key);
    return defaults[key];
  };
  const contactDays = days("buyer_contact_days");
  let holdDays = days("deletion_hold_days");
  // The purge would delete a held address before the date that the buyer was told.
  if (holdDays > contactDays) {
    fallbacks.push("deletion_hold_days");
    holdDays = contactDays;
  }
  const matchingText = (key: "purge_cron" | "purge_schedule_id" | "qstash_url", shape: RegExp): string => {
    if (record[key] === undefined) return defaults[key];
    const v = record[key];
    if (typeof v === "string" && shape.test(v.trim())) return v.trim();
    fallbacks.push(key);
    return defaults[key];
  };
  const out = {
    buyer_contact_days: contactDays,
    deletion_hold_days: holdDays,
    purge_cron: matchingText("purge_cron", CRON_SHAPE),
    purge_schedule_id: matchingText("purge_schedule_id", /^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/),
    qstash_url: matchingText("qstash_url", QSTASH_HOSTED),
  };
  if (fallbacks.length > 0) faultFallback("global.json", `invalid retention values for ${fallbacks.join(", ")}`);
  return out;
}

export function loadDeliverySection(raw: Record<string, unknown> | undefined, sandboxRegistryRef = ""): GlobalSettings["delivery"] {
  const defaults = DEFAULT_GLOBAL.delivery;
  // No usable delivery section (no global.json on a deployment, or a malformed one): the env override and the sandbox check still
  // apply (audit H7).
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    const fallback = sectionFallback("delivery", raw, defaults);
    return { ...fallback, download_origin: deliveryOriginFor(fallback.download_origin, defaults.download_origin, sandboxRegistryRef) };
  }
  const record = raw as Partial<GlobalSettings["delivery"]> & Record<string, unknown>;
  const fallbacks: string[] = [];
  const str = (
    key:
      | "bucket"
      | "short_domain"
      | "send_kind"
      | "link_key_env"
      | "link_key_id"
      | "download_origin"
      | "stored_message_since"
      | "buyer_consent_metadata_key",
  ): string => {
    if (!(key in record)) return defaults[key];
    const candidate = record[key];
    if (typeof candidate === "string" && candidate.trim() !== "" && candidate === candidate.trim()) return candidate;
    fallbacks.push(key);
    return defaults[key];
  };
  const posInt = (
    key:
      | "link_ttl_days"
      | "refund_window_days"
      | "signed_url_seconds"
      | "stuck_claim_after_seconds"
      | "stuck_claim_list_limit"
      | "stored_message_resend_max_age_hours"
      | "buyer_typical_minutes"
      | "buyer_support_after_hours"
      | "terminal_reject_lookback_hours"
      | "terminal_reject_list_limit",
    min: number,
    max: number,
  ): number => {
    if (!(key in record)) return defaults[key];
    const candidate = record[key];
    if (intInRange(candidate, min, max)) return candidate;
    fallbacks.push(key);
    return defaults[key];
  };
  // An env var name, never a value: an invalid name falls back to the default (and warns) so the key lookup stays well-formed.
  const linkKeyEnv = str("link_key_env");
  const validLinkKeyEnv = /^[A-Z][A-Z0-9_]{0,63}$/.test(linkKeyEnv);
  if (!validLinkKeyEnv) fallbacks.push("link_key_env");
  // A key id travels inside the ciphertext envelope, which separates fields with ":", so it is restricted to a safe charset.
  const linkKeyId = str("link_key_id");
  const validLinkKeyId = /^[A-Za-z0-9-]{1,32}$/.test(linkKeyId);
  if (!validLinkKeyId) fallbacks.push("link_key_id");
  // The buyer link origin: https, host only. Anything else falls back to the default (and warns).
  const downloadOrigin = str("download_origin");
  const validDownloadOrigin = /^https:\/\/[a-z0-9.-]+$/i.test(downloadOrigin);
  if (!validDownloadOrigin) fallbacks.push("download_origin");
  const storedSince = str("stored_message_since");
  const validStoredSince = Number.isFinite(Date.parse(storedSince));
  if (!validStoredSince) fallbacks.push("stored_message_since");
  const out = {
    bucket: str("bucket"),
    link_ttl_days: posInt("link_ttl_days", 1, 365),
    // The buyer legal pages are generated from this value (scripts/sync_legal_settings.ts). 14 is the EU and UK legal minimum.
    refund_window_days: posInt("refund_window_days", 14, 365),
    signed_url_seconds: posInt("signed_url_seconds", 30, 3600),
    short_domain: str("short_domain"),
    send_kind: str("send_kind"),
    stuck_claim_after_seconds: posInt("stuck_claim_after_seconds", 60, 86400),
    stuck_claim_list_limit: posInt("stuck_claim_list_limit", 1, 10000),
    terminal_reject_lookback_hours: posInt("terminal_reject_lookback_hours", 1, 8760),
    terminal_reject_list_limit: posInt("terminal_reject_list_limit", 1, 1000),
    link_key_env: validLinkKeyEnv ? linkKeyEnv : defaults.link_key_env,
    link_key_id: validLinkKeyId ? linkKeyId : defaults.link_key_id,
    download_origin: deliveryOriginFor(validDownloadOrigin ? downloadOrigin : defaults.download_origin, defaults.download_origin, sandboxRegistryRef),
    stored_message_since: validStoredSince ? storedSince : defaults.stored_message_since,
    stored_message_resend_max_age_hours: posInt("stored_message_resend_max_age_hours", 1, 24),
    buyer_typical_minutes: posInt("buyer_typical_minutes", 1, 60),
    buyer_support_after_hours: posInt("buyer_support_after_hours", 1, 24),
    // A metadata key name, not a value: the charset keeps it a plain key in a checkout link query. The two names that already carry
    // the link source and the product would overwrite the consent. Invalid falls back.
    buyer_consent_metadata_key: /^(?!(?:reference_id|product_id)$)[a-z][a-z0-9_]{0,63}$/.test(str("buyer_consent_metadata_key"))
      ? str("buyer_consent_metadata_key")
      : defaults.buyer_consent_metadata_key,
  };
  if (fallbacks.length > 0) faultFallback("global.json", `invalid delivery values for ${fallbacks.join(", ")}`);
  return out;
}

/** email_address: shallow merge, but typo_domains must be a non-empty list of hostnames (else the default, with a warning). */
export function loadEmailAddressSection(raw: Record<string, unknown> | undefined): GlobalSettings["email_address"] {
  const base = DEFAULT_GLOBAL.email_address;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return sectionFallback("email_address", raw, base);
  const domains = raw.typo_domains;
  const valid =
    Array.isArray(domains) &&
    domains.length > 0 &&
    domains.every((d) => typeof d === "string" && /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(d));
  if (raw.typo_domains !== undefined && !valid) faultFallback("global.json", "invalid email_address values for typo_domains");
  return { ...base, ...raw, typo_domains: valid ? (domains as string[]) : base.typo_domains };
}

/** email: shallow merge, but retryable_error_names must be a non-empty string[] (a string would make
 *  `.includes` a substring match; a number would throw inside sendEmail's error path). */
export function loadEmailSection(raw: Record<string, unknown> | undefined): GlobalSettings["email"] {
  const defaults = DEFAULT_GLOBAL.email;
  const rawEmail = sectionOverlay("email", raw);
  const merged = { ...defaults, ...rawEmail } as GlobalSettings["email"];
  const isAddr = (value: unknown): value is string => typeof value === "string" && value.trim() !== "" && value.includes("@");
  for (const roleKey of ["support", "billing", "privacy", "legal"] as const) {
    if (!isAddr(merged[roleKey])) {
      faultFallback("global.json", `invalid email values for ${roleKey}`);
      merged[roleKey] = defaults[roleKey];
    } else {
      merged[roleKey] = merged[roleKey].trim();
    }
  }
  // Keep sender and from aligned when only one is overridden.
  const rawSender = rawEmail.sender;
  const rawFrom = rawEmail.from;
  if (rawSender !== undefined && !isAddr(rawSender)) {
    faultFallback("global.json", "invalid email values for sender");
    merged.sender = defaults.sender;
  }
  if (rawFrom !== undefined && !isAddr(rawFrom)) {
    faultFallback("global.json", "invalid email values for from");
    merged.from = defaults.from;
  }
  if (rawSender !== undefined && rawFrom === undefined && isAddr(merged.sender)) {
    merged.from = merged.sender;
  } else if (rawFrom !== undefined && rawSender === undefined && isAddr(merged.from)) {
    merged.sender = merged.from;
  }
  const names = rawEmail.retryable_error_names;
  if (names !== undefined && !(Array.isArray(names) && names.length > 0 && names.every((entry) => typeof entry === "string" && entry !== "" && entry === entry.trim()))) {
    faultFallback("global.json", "invalid email values for retryable_error_names");
    merged.retryable_error_names = DEFAULT_GLOBAL.email.retryable_error_names;
  }
  // The concurrent-request status must be a 4xx; anything else would silently never match and reclassify the outcome.
  if (!intInRange(merged.concurrent_request_status, 400, 499)) {
    faultFallback("global.json", "invalid email values for concurrent_request_status");
    merged.concurrent_request_status = DEFAULT_GLOBAL.email.concurrent_request_status;
  }
  if (typeof merged.concurrent_request_error_name !== "string" || merged.concurrent_request_error_name.trim() === "") {
    faultFallback("global.json", "invalid email values for concurrent_request_error_name");
    merged.concurrent_request_error_name = DEFAULT_GLOBAL.email.concurrent_request_error_name;
  }
  if (!intInRange(merged.address_rejected_status, 400, 499)) {
    faultFallback("global.json", "invalid email values for address_rejected_status");
    merged.address_rejected_status = DEFAULT_GLOBAL.email.address_rejected_status;
  }
  return merged;
}

export const BOOK_PREVIEW_LIMITS = {
  render_scale: { min: 1, max: 3 },
  max_preview_pages: { min: 2, max: 32 },
  page_width_px: { min: 200, max: 800 },
  page_height_px: { min: 300, max: 1200 },
  min_width_px: { min: 180, max: 600 },
  max_width_px: { min: 280, max: 900 },
  min_height_px: { min: 240, max: 900 },
  max_height_px: { min: 360, max: 1400 },
  flipping_time_ms: { min: 150, max: 2000 },
  max_shadow_opacity: { min: 0, max: 1 },
  swipe_distance_px: { min: 10, max: 120 },
  visibility_margin_px: { min: 0, max: 1000 },
  resize_min_delta_px: { min: 0, max: 50 },
  zoom_level: { min: 1, max: 3 },
  zoom_levels_length: { min: 2, max: 5 },
  read_aloud_rate: { min: 0.5, max: 3 },
  read_aloud_rates_length: { min: 1, max: 8 },
  read_aloud_max_chunk_chars: { min: 60, max: 500 },
  read_aloud_voice_list_length: { min: 0, max: 50 },
  read_aloud_gender_order_length: { min: 1, max: 2 },
  text_line_y_tolerance: { min: 0.5, max: 12 },
  text_heading_scale_ratio: { min: 1.05, max: 2.5 },
  text_major_heading_scale_ratio: { min: 1.1, max: 3.0 },
  text_paragraph_gap_ratio: { min: 1.1, max: 4.0 },
  text_max_heading_chars: { min: 20, max: 240 },
  text_bottom_margin_ratio: { min: 0.01, max: 0.25 },
  text_fallback_page_height_pt: { min: 200, max: 2000 },
  text_folio_max_scale_ratio: { min: 0.5, max: 3.0 },
  text_folio_max_digits: { min: 1, max: 8 },
  text_folio_roman_max_length: { min: 1, max: 16 },
} as const;

/** BCP 47 primary subtag plus optional subtags, e.g. "en", "en-US", "zh-Hant-TW". Structural format check only. */
const READ_ALOUD_LANG_RE = /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/;

/** Parses read_aloud.voice field by field; any invalid field keeps its default and is reported as a fallback. */
function parseReadAloudVoice(
  raw: unknown,
  defaults: BookPreviewReadAloudVoiceSettings,
  fallbacks: string[],
): BookPreviewReadAloudVoiceSettings {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    fallbacks.push("read_aloud.voice");
    return defaults;
  }
  const rec = raw as Record<string, unknown>;
  const pick = <T>(key: string, parse: (value: unknown) => T | null, fallback: T): T => {
    if (!(key in rec)) return fallback;
    const parsed = parse(rec[key]);
    if (parsed !== null) return parsed;
    fallbacks.push(`read_aloud.voice.${key}`);
    return fallback;
  };
  const stringList = (value: unknown): string[] | null => {
    const { min, max } = BOOK_PREVIEW_LIMITS.read_aloud_voice_list_length;
    if (!Array.isArray(value) || value.length < min || value.length > max) return null;
    const trimmed = value.map((item) => (typeof item === "string" ? item.trim() : ""));
    return trimmed.every((item) => item !== "") ? trimmed : null;
  };
  const genderList = (value: unknown): Array<"female" | "male"> | null => {
    const { min, max } = BOOK_PREVIEW_LIMITS.read_aloud_gender_order_length;
    if (!Array.isArray(value) || value.length < min || value.length > max) return null;
    const valid = value.every((g) => g === "female" || g === "male") && new Set(value).size === value.length;
    return valid ? (value as Array<"female" | "male">) : null;
  };
  return {
    lang: pick("lang", (v) => (typeof v === "string" && READ_ALOUD_LANG_RE.test(v.trim()) ? v.trim() : null), defaults.lang),
    quality_markers: pick("quality_markers", stringList, defaults.quality_markers),
    gender_order: pick("gender_order", genderList, defaults.gender_order),
    female_name_hints: pick("female_name_hints", stringList, defaults.female_name_hints),
    male_name_hints: pick("male_name_hints", stringList, defaults.male_name_hints),
  };
}

function isSafeBooksPrefix(prefixValue: unknown): prefixValue is string {
  return typeof prefixValue === "string" && /^\/books\/[a-z0-9_-]+$/.test(prefixValue);
}

export function loadBookPreviewSection(raw: Record<string, unknown> | undefined): BookPreviewSettings {
  const defaults = DEFAULT_GLOBAL.book_preview;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return sectionFallback("book_preview", raw, defaults);
  const fallbacks: string[] = [];
  const intField = (
    key:
      | "max_preview_pages"
      | "page_width_px"
      | "page_height_px"
      | "min_width_px"
      | "max_width_px"
      | "min_height_px"
      | "max_height_px"
      | "flipping_time_ms"
      | "swipe_distance_px"
      | "visibility_margin_px"
      | "resize_min_delta_px",
  ): number => {
    if (!hasOwn(raw, key)) return defaults[key];
    const rawValue = raw[key];
    const { min, max } = BOOK_PREVIEW_LIMITS[key];
    if (intInRange(rawValue, min, max)) return rawValue;
    fallbacks.push(key);
    return defaults[key];
  };
  const floatField = (key: "render_scale" | "max_shadow_opacity"): number => {
    if (!hasOwn(raw, key)) return defaults[key];
    const rawValue = raw[key];
    const { min, max } = BOOK_PREVIEW_LIMITS[key];
    if (typeof rawValue === "number" && Number.isFinite(rawValue) && rawValue >= min && rawValue <= max) return rawValue;
    fallbacks.push(key);
    return defaults[key];
  };
  const boolField = (key: "show_cover" | "use_portrait"): boolean => {
    if (!hasOwn(raw, key)) return defaults[key];
    const rawValue = raw[key];
    if (typeof rawValue === "boolean") return rawValue;
    fallbacks.push(key);
    return defaults[key];
  };
  const strField = (key: "heading" | "subheading"): string => {
    if (!hasOwn(raw, key)) return defaults[key];
    const rawValue = raw[key];
    if (typeof rawValue === "string" && rawValue.trim() !== "") return rawValue.trim();
    fallbacks.push(key);
    return defaults[key];
  };
  let pdfWorkerSrc = defaults.pdf_worker_src;
  if (hasOwn(raw, "pdf_worker_src")) {
    if (typeof raw.pdf_worker_src === "string" && /^\/[a-z0-9/_.-]+\.mjs$/.test(raw.pdf_worker_src) && !raw.pdf_worker_src.includes("..")) {
      pdfWorkerSrc = raw.pdf_worker_src;
    } else {
      fallbacks.push("pdf_worker_src");
    }
  }
  const minW = intField("min_width_px");
  const maxW = Math.max(minW, intField("max_width_px"));
  const minH = intField("min_height_px");
  const maxH = Math.max(minH, intField("max_height_px"));

  let zoomLevels: ReadonlyArray<number> = defaults.zoom_levels;
  if (hasOwn(raw, "zoom_levels")) {
    const candidate = raw.zoom_levels;
    const validZoomArray =
      Array.isArray(candidate) &&
      candidate.length >= BOOK_PREVIEW_LIMITS.zoom_levels_length.min &&
      candidate.length <= BOOK_PREVIEW_LIMITS.zoom_levels_length.max &&
      candidate.every(
        (zoomFactor, idx) =>
          typeof zoomFactor === "number" &&
          Number.isFinite(zoomFactor) &&
          zoomFactor >= BOOK_PREVIEW_LIMITS.zoom_level.min &&
          zoomFactor <= BOOK_PREVIEW_LIMITS.zoom_level.max &&
          (idx === 0 ? zoomFactor === 1 : zoomFactor > (candidate[idx - 1] as number)),
      );
    if (validZoomArray) zoomLevels = [...(candidate as number[])];
    else fallbacks.push("zoom_levels");
  }

  let toolbarLabels: BookPreviewToolbarLabels = defaults.toolbar_labels;
  if (hasOwn(raw, "toolbar_labels")) {
    const tlRaw = raw.toolbar_labels;
    if (tlRaw && typeof tlRaw === "object" && !Array.isArray(tlRaw)) {
      const rec = tlRaw as Record<string, unknown>;
      const labelField = (labelKey: keyof BookPreviewToolbarLabels): string => {
        if (!(labelKey in rec)) return defaults.toolbar_labels[labelKey];
        if (typeof rec[labelKey] === "string" && rec[labelKey].trim() !== "") return rec[labelKey].trim();
        fallbacks.push(`toolbar_labels.${labelKey}`);
        return defaults.toolbar_labels[labelKey];
      };
      toolbarLabels = {
        toolbar_aria_label: labelField("toolbar_aria_label"),
        zoom_in: labelField("zoom_in"),
        zoom_out: labelField("zoom_out"),
        reset_zoom: labelField("reset_zoom"),
        go_to_page: labelField("go_to_page"),
        go_to_page_submit: labelField("go_to_page_submit"),
        prev_page: labelField("prev_page"),
        next_page: labelField("next_page"),
        navigation_aria_label: labelField("navigation_aria_label"),
        region_aria_label: labelField("region_aria_label"),
      };
    } else {
      fallbacks.push("toolbar_labels");
    }
  }

  let readAloud: BookPreviewReadAloudSettings = defaults.read_aloud;
  if (hasOwn(raw, "read_aloud")) {
    const raRaw = raw.read_aloud;
    if (raRaw && typeof raRaw === "object" && !Array.isArray(raRaw)) {
      const rec = raRaw as Record<string, unknown>;
      let enabled = defaults.read_aloud.enabled;
      if ("enabled" in rec) {
        if (typeof rec.enabled === "boolean") enabled = rec.enabled;
        else fallbacks.push("read_aloud.enabled");
      }

      let rates: ReadonlyArray<number> = defaults.read_aloud.rates;
      if ("rates" in rec) {
        const candidate = rec.rates;
        const validRates =
          Array.isArray(candidate) &&
          candidate.length >= BOOK_PREVIEW_LIMITS.read_aloud_rates_length.min &&
          candidate.length <= BOOK_PREVIEW_LIMITS.read_aloud_rates_length.max &&
          candidate.every(
            (rate, idx) =>
              typeof rate === "number" &&
              Number.isFinite(rate) &&
              rate >= BOOK_PREVIEW_LIMITS.read_aloud_rate.min &&
              rate <= BOOK_PREVIEW_LIMITS.read_aloud_rate.max &&
              (idx === 0 || rate > (candidate[idx - 1] as number)),
          );
        if (validRates) rates = [...(candidate as number[])];
        else fallbacks.push("read_aloud.rates");
      }

      let defaultRate = rates.includes(defaults.read_aloud.default_rate)
        ? defaults.read_aloud.default_rate
        : (rates.at(0) ?? defaults.read_aloud.default_rate);
      if ("default_rate" in rec) {
        const dr = rec.default_rate;
        if (typeof dr === "number" && Number.isFinite(dr) && rates.includes(dr)) {
          defaultRate = dr;
        } else {
          fallbacks.push("read_aloud.default_rate");
        }
      }

      let maxChunkChars = defaults.read_aloud.max_chunk_chars;
      if ("max_chunk_chars" in rec) {
        if (
          intInRange(
            rec.max_chunk_chars,
            BOOK_PREVIEW_LIMITS.read_aloud_max_chunk_chars.min,
            BOOK_PREVIEW_LIMITS.read_aloud_max_chunk_chars.max,
          )
        ) {
          maxChunkChars = rec.max_chunk_chars;
        } else {
          fallbacks.push("read_aloud.max_chunk_chars");
        }
      }

      let raLabels: BookPreviewReadAloudLabels = defaults.read_aloud.labels;
      if ("labels" in rec) {
        const lRaw = rec.labels;
        if (lRaw && typeof lRaw === "object" && !Array.isArray(lRaw)) {
          const lRec = lRaw as Record<string, unknown>;
          const raLabelField = (labelKey: keyof BookPreviewReadAloudLabels): string => {
            if (!(labelKey in lRec)) return defaults.read_aloud.labels[labelKey];
            const rawLabel = lRec[labelKey];
            if (typeof rawLabel === "string" && rawLabel.trim() !== "") return rawLabel.trim();
            fallbacks.push(`read_aloud.labels.${labelKey}`);
            return defaults.read_aloud.labels[labelKey];
          };
          const raUrlField = (labelKey: "fallback_advisory_link_url"): string => {
            if (!(labelKey in lRec)) return defaults.read_aloud.labels[labelKey];
            const rawUrl = lRec[labelKey];
            if (typeof rawUrl === "string") {
              const trimmed = rawUrl.trim();
              if (trimmed.startsWith("https://") && URL.canParse(trimmed)) {
                const parsed = new URL(trimmed);
                if (parsed.protocol === "https:" && !parsed.username && !parsed.password) return trimmed;
              }
            }
            fallbacks.push(`read_aloud.labels.${labelKey}`);
            return defaults.read_aloud.labels[labelKey];
          };
          raLabels = {
            group_aria_label: raLabelField("group_aria_label"),
            play: raLabelField("play"),
            pause: raLabelField("pause"),
            resume: raLabelField("resume"),
            stop: raLabelField("stop"),
            play_tooltip: raLabelField("play_tooltip"),
            pause_tooltip: raLabelField("pause_tooltip"),
            resume_tooltip: raLabelField("resume_tooltip"),
            stop_tooltip: raLabelField("stop_tooltip"),
            usage_hint: raLabelField("usage_hint"),
            play_text: raLabelField("play_text"),
            pause_text: raLabelField("pause_text"),
            resume_text: raLabelField("resume_text"),
            stop_text: raLabelField("stop_text"),
            speed_aria_label: raLabelField("speed_aria_label"),
            rate_suffix: raLabelField("rate_suffix"),
            finished_announcement: raLabelField("finished_announcement"),
            fallback_advisory_text: raLabelField("fallback_advisory_text"),
            fallback_advisory_link_label: raLabelField("fallback_advisory_link_label"),
            fallback_advisory_link_url: raUrlField("fallback_advisory_link_url"),
          };
        } else {
          fallbacks.push("read_aloud.labels");
        }
      }

      let highlightWords = defaults.read_aloud.highlight_words;
      if ("highlight_words" in rec) {
        if (typeof rec.highlight_words === "boolean") highlightWords = rec.highlight_words;
        else fallbacks.push("read_aloud.highlight_words");
      }

      let continueOnPageTurn = defaults.read_aloud.continue_on_page_turn;
      if ("continue_on_page_turn" in rec) {
        if (typeof rec.continue_on_page_turn === "boolean") continueOnPageTurn = rec.continue_on_page_turn;
        else fallbacks.push("read_aloud.continue_on_page_turn");
      }

      const voice = "voice" in rec
        ? parseReadAloudVoice(rec.voice, defaults.read_aloud.voice, fallbacks)
        : defaults.read_aloud.voice;

      readAloud = {
        enabled,
        rates,
        default_rate: defaultRate,
        max_chunk_chars: maxChunkChars,
        highlight_words: highlightWords,
        continue_on_page_turn: continueOnPageTurn,
        voice,
        labels: raLabels,
      };
    } else {
      fallbacks.push("read_aloud");
    }
  }

  let textStructure: BookPreviewTextStructureSettings = defaults.text_structure;
  if (hasOwn(raw, "text_structure")) {
    const tsRaw = raw.text_structure;
    if (tsRaw && typeof tsRaw === "object" && !Array.isArray(tsRaw)) {
      const rec = tsRaw as Record<string, unknown>;
      const tsFloat = (
        fieldKey:
          | "line_y_tolerance"
          | "heading_scale_ratio"
          | "major_heading_scale_ratio"
          | "paragraph_gap_ratio"
          | "bottom_margin_ratio"
          | "fallback_page_height_pt"
          | "folio_max_scale_ratio",
        limitKey:
          | "text_line_y_tolerance"
          | "text_heading_scale_ratio"
          | "text_major_heading_scale_ratio"
          | "text_paragraph_gap_ratio"
          | "text_bottom_margin_ratio"
          | "text_fallback_page_height_pt"
          | "text_folio_max_scale_ratio",
      ): number => {
        if (!(fieldKey in rec)) return defaults.text_structure[fieldKey];
        const rawValue = rec[fieldKey];
        const { min, max } = BOOK_PREVIEW_LIMITS[limitKey];
        if (typeof rawValue === "number" && Number.isFinite(rawValue) && rawValue >= min && rawValue <= max) return rawValue;
        fallbacks.push(`text_structure.${fieldKey}`);
        return defaults.text_structure[fieldKey];
      };
      const tsStr = (fieldKey: "toggle_single" | "toggle_plural" | "page_label_prefix"): string => {
        if (!(fieldKey in rec)) return defaults.text_structure[fieldKey];
        const rawLabel = rec[fieldKey];
        if (typeof rawLabel === "string" && rawLabel.trim() !== "") return rawLabel.trim();
        fallbacks.push(`text_structure.${fieldKey}`);
        return defaults.text_structure[fieldKey];
      };
      const headingRatio = tsFloat("heading_scale_ratio", "text_heading_scale_ratio");
      const majorRatioRaw = tsFloat("major_heading_scale_ratio", "text_major_heading_scale_ratio");
      const majorRatio = majorRatioRaw >= headingRatio ? majorRatioRaw : Math.max(headingRatio, defaults.text_structure.major_heading_scale_ratio);
      if (majorRatioRaw < headingRatio) fallbacks.push("text_structure.major_heading_scale_ratio");

      let maxHeadingChars = defaults.text_structure.max_heading_chars;
      if ("max_heading_chars" in rec) {
        if (intInRange(rec.max_heading_chars, BOOK_PREVIEW_LIMITS.text_max_heading_chars.min, BOOK_PREVIEW_LIMITS.text_max_heading_chars.max)) {
          maxHeadingChars = rec.max_heading_chars;
        } else {
          fallbacks.push("text_structure.max_heading_chars");
        }
      }

      let stripMarginFolios = defaults.text_structure.strip_margin_folios;
      if ("strip_margin_folios" in rec) {
        if (typeof rec.strip_margin_folios === "boolean") stripMarginFolios = rec.strip_margin_folios;
        else fallbacks.push("text_structure.strip_margin_folios");
      }

      let folioMaxDigits = defaults.text_structure.folio_max_digits;
      if ("folio_max_digits" in rec) {
        if (
          intInRange(
            rec.folio_max_digits,
            BOOK_PREVIEW_LIMITS.text_folio_max_digits.min,
            BOOK_PREVIEW_LIMITS.text_folio_max_digits.max,
          )
        ) {
          folioMaxDigits = rec.folio_max_digits;
        } else {
          fallbacks.push("text_structure.folio_max_digits");
        }
      }

      let allowRomanFolios = defaults.text_structure.allow_roman_folios;
      if ("allow_roman_folios" in rec) {
        if (typeof rec.allow_roman_folios === "boolean") allowRomanFolios = rec.allow_roman_folios;
        else fallbacks.push("text_structure.allow_roman_folios");
      }

      let folioRomanMaxLength = defaults.text_structure.folio_roman_max_length;
      if ("folio_roman_max_length" in rec) {
        if (
          intInRange(
            rec.folio_roman_max_length,
            BOOK_PREVIEW_LIMITS.text_folio_roman_max_length.min,
            BOOK_PREVIEW_LIMITS.text_folio_roman_max_length.max,
          )
        ) {
          folioRomanMaxLength = rec.folio_roman_max_length;
        } else {
          fallbacks.push("text_structure.folio_roman_max_length");
        }
      }

      let pageLandmarks: BookPreviewPageLandmarkLabels = defaults.text_structure.page_landmarks;
      if ("page_landmarks" in rec) {
        const plRaw = rec.page_landmarks;
        if (plRaw && typeof plRaw === "object" && !Array.isArray(plRaw)) {
          const plRec = plRaw as Record<string, unknown>;
          const plField = (landmarkKey: keyof BookPreviewPageLandmarkLabels): string => {
            if (!(landmarkKey in plRec)) return defaults.text_structure.page_landmarks[landmarkKey];
            const rawLandmark = plRec[landmarkKey];
            if (typeof rawLandmark === "string" && rawLandmark.trim() !== "") return rawLandmark.trim();
            fallbacks.push(`text_structure.page_landmarks.${landmarkKey}`);
            return defaults.text_structure.page_landmarks[landmarkKey];
          };
          pageLandmarks = {
            front_cover: plField("front_cover"),
            title_page: plField("title_page"),
            table_of_contents: plField("table_of_contents"),
            part_opener: plField("part_opener"),
            chapter_opener: plField("chapter_opener"),
            back_cover: plField("back_cover"),
          };
        } else {
          fallbacks.push("text_structure.page_landmarks");
        }
      }

      textStructure = {
        line_y_tolerance: tsFloat("line_y_tolerance", "text_line_y_tolerance"),
        heading_scale_ratio: headingRatio,
        major_heading_scale_ratio: majorRatio,
        paragraph_gap_ratio: tsFloat("paragraph_gap_ratio", "text_paragraph_gap_ratio"),
        max_heading_chars: maxHeadingChars,
        strip_margin_folios: stripMarginFolios,
        bottom_margin_ratio: tsFloat("bottom_margin_ratio", "text_bottom_margin_ratio"),
        fallback_page_height_pt: tsFloat("fallback_page_height_pt", "text_fallback_page_height_pt"),
        folio_max_scale_ratio: tsFloat("folio_max_scale_ratio", "text_folio_max_scale_ratio"),
        folio_max_digits: folioMaxDigits,
        allow_roman_folios: allowRomanFolios,
        folio_roman_max_length: folioRomanMaxLength,
        toggle_single: tsStr("toggle_single"),
        toggle_plural: tsStr("toggle_plural"),
        page_label_prefix: tsStr("page_label_prefix"),
        page_landmarks: pageLandmarks,
      };
    } else {
      fallbacks.push("text_structure");
    }
  }

  if (fallbacks.length > 0) faultFallback("global.json", `invalid book_preview values for ${fallbacks.join(", ")}`);
  return {
    pdf_worker_src: pdfWorkerSrc,
    render_scale: floatField("render_scale"),
    max_preview_pages: intField("max_preview_pages"),
    page_width_px: intField("page_width_px"),
    page_height_px: intField("page_height_px"),
    min_width_px: minW,
    max_width_px: maxW,
    min_height_px: minH,
    max_height_px: maxH,
    flipping_time_ms: intField("flipping_time_ms"),
    max_shadow_opacity: floatField("max_shadow_opacity"),
    swipe_distance_px: intField("swipe_distance_px"),
    visibility_margin_px: intField("visibility_margin_px"),
    resize_min_delta_px: intField("resize_min_delta_px"),
    show_cover: boolField("show_cover"),
    use_portrait: boolField("use_portrait"),
    heading: strField("heading"),
    subheading: strField("subheading"),
    zoom_levels: zoomLevels,
    toolbar_labels: toolbarLabels,
    read_aloud: readAloud,
    text_structure: textStructure,
  };
}

export const GLOBAL: GlobalSettings = loadGlobal();

/** Expand a leading `~/` (or bare `~`) to $HOME; non-tilde paths pass through. */
export function expandHome(p: string, home: string): string {
  if (home && (p === "~" || p.startsWith("~/"))) return path.join(home, p.slice(1));
  return p;
}

/** True when the process runs on a production-shaped money path: NODE_ENV=production,
 *  ANY VERCEL_ENV value (Vercel previews get the same fail-closed guards), or an AWS
 *  Lambda runtime. Guards that protect money writes (distributed idempotency lock,
 *  durable manual-review DLQ) must demand their infrastructure whenever this returns
 *  true — fail CLOSED when ambiguous; only a bare local/test runtime (no signal at
 *  all) may keep the optional-infra behavior. */
export function isMoneyPath(): boolean {
  return (
    process.env.NODE_ENV === "production" ||
    process.env.VERCEL_ENV !== undefined ||
    !!process.env.AWS_LAMBDA_FUNCTION_NAME
  );
}

// ---------------------------------------------------------------------------
// Booking switches (docs/specs/payment-environment-switches.md). Explicit values, fail closed. No value for either switch is set in
// code (DEFAULT_GLOBAL omits both keys). Nothing is inferred from VERCEL_ENV, NODE_ENV or the host name. Per environment: an env var
// wins when set (Vercel sets env per environment); otherwise the global.json value. A switch that is unset in env and absent from the
// settings source reads as OFF, refuses the booking, and is reported to Sentry at error level, naming the key (bookingAllowed).
// ---------------------------------------------------------------------------
export const BOOKING_ENV_VARS = {
  sandboxCheckoutEnabled: "PAYMENTS_SANDBOX_CHECKOUT_ENABLED",
  liveBookingEnabled: "PAYMENTS_LIVE_BOOKING_ENABLED",
  sandboxDatabaseRef: "PAYMENTS_SANDBOX_DATABASE_REF",
} as const;

export type BookingMode = "sandbox" | "live";

export interface BookingSwitches {
  sandboxCheckoutEnabled: boolean;
  liveBookingEnabled: boolean;
  sandboxDatabaseRef: string;
}

/** The registry key behind each booking switch. */
export type BookingKey = "sandbox_checkout_enabled" | "live_booking_enabled";

function bookingBoolean(envName: string, fromRegistry: boolean | undefined): boolean {
  const raw = process.env[envName];
  // An absent registry value (undefined) reads as OFF. The refusal is reported at the seam (absentBookingKey), not here.
  if (raw === undefined || raw === "") return fromRegistry === true;
  // Exact match, as the spec says: " true", "TRUE" and "1" are configuration faults, not accepted values.
  if (raw === "true") return true;
  if (raw === "false") return false;
  // Refuse (off), and report to the console and Sentry. A fault is never accepted, and never silently ignored.
  reportPaymentFault(new Error(`${envName} must be exactly "true" or "false" (got an invalid value); booking switch treated as off`), {
    area: "settings_registry.booking",
    level: "error",
    tags: { path: "booking_env_invalid", env: envName },
  });
  return false;
}

/** Resolved switch values for this runtime. `payments` defaults to the registry section so callers and tests share one source. */
export function resolveBookingSwitches(
  payments: Pick<GlobalSettings["payments"], "sandbox_checkout_enabled" | "live_booking_enabled" | "sandbox_database_ref"> = GLOBAL.payments,
): BookingSwitches {
  const envRef = process.env[BOOKING_ENV_VARS.sandboxDatabaseRef];
  const registryRef = (payments.sandbox_database_ref ?? "").trim();
  return {
    sandboxCheckoutEnabled: bookingBoolean(BOOKING_ENV_VARS.sandboxCheckoutEnabled, payments.sandbox_checkout_enabled),
    liveBookingEnabled: bookingBoolean(BOOKING_ENV_VARS.liveBookingEnabled, payments.live_booking_enabled),
    sandboxDatabaseRef: envRef !== undefined && envRef !== "" ? envRef : registryRef,
  };
}

/**
 * The registry key behind the switch a booking mode reads, when neither its env var nor the settings source sets it (so the switch
 * reads as OFF). Null when the switch has a value, or for a mode that has no switch. The refusal seam calls this to decide whether
 * its one Sentry event names the absent key (reportAbsentBookingKey) or the ordinary switch-off refusal.
 */
export function absentBookingKey(mode: string | null | undefined, payments: Pick<GlobalSettings["payments"], BookingKey> = GLOBAL.payments): BookingKey | null {
  const isSandbox = mode === "sandbox";
  if (!isSandbox && mode !== "live") return null;
  const envName = isSandbox ? BOOKING_ENV_VARS.sandboxCheckoutEnabled : BOOKING_ENV_VARS.liveBookingEnabled;
  const key: BookingKey = isSandbox ? "sandbox_checkout_enabled" : "live_booking_enabled";
  const raw = process.env[envName];
  if (raw !== undefined && raw !== "") return null;
  return payments[key] === undefined ? key : null;
}

/**
 * The env var behind a booking mode's switch when it holds a value other than exactly "true" or "false". Null when it is unset,
 * valid, or for a mode with no switch. resolveBookingSwitches has already reported that value (booking_env_invalid, error level),
 * so the refusal seam calls this to send no second event for the same refused checkout (cubic P2, PR 170).
 */
export function invalidBookingEnv(mode: string | null | undefined): string | null {
  if (mode !== "sandbox" && mode !== "live") return null;
  const envName = mode === "sandbox" ? BOOKING_ENV_VARS.sandboxCheckoutEnabled : BOOKING_ENV_VARS.liveBookingEnabled;
  const raw = process.env[envName];
  if (raw === undefined || raw === "" || raw === "true" || raw === "false") return null;
  return envName;
}

/** The one Sentry event for a refused booking whose switch key is absent: error level, naming the key. Call it only at the seam
 *  that refuses the booking, and only when absentBookingKey returned the key, so one refusal is one event. */
export function reportAbsentBookingKey(key: BookingKey): void {
  reportPaymentFault(new Error(`payments.${key} is absent from the settings source and its env var is unset; the booking switch is treated as off and the booking is refused`), {
    area: "settings_registry.booking",
    level: "error",
    tags: { path: "booking_key_absent", key: `payments.${key}` },
  });
}

/** I1: true only when SUPABASE_URL is exactly the registered sandbox database (`<ref>.supabase.co`). Empty ref or a missing or
 *  invalid URL refuses. Same exact-host shape as the Creem test-database check (creem_test_database_ref). */
/** The production Supabase project ref. Sandbox never books against it, whatever I1 is configured to. This is the one universal
 *  refusal that replaces the deployment-level guard (ADR-0078 Decision 5b (PR #180)). It is a constant, so a misconfigured I1 cannot open it. */
export const PRODUCTION_SUPABASE_REF = "hywqftbcjhfjegypzpzd";

export function sandboxDatabaseMatches(ref: string): boolean {
  const expected = ref.trim();
  if (expected === "") return false;
  if (expected === PRODUCTION_SUPABASE_REF) return false;
  const supabaseUrl = process.env.SUPABASE_URL;
  if (!supabaseUrl) return false;
  try {
    // https only, with no port and no userinfo: the service key must never travel in cleartext or to a look-alike authority.
    const u = new URL(supabaseUrl);
    if (u.hostname === `${PRODUCTION_SUPABASE_REF}.supabase.co`) return false;
    return u.protocol === "https:" && u.port === "" && u.username === "" && u.password === "" && u.hostname === `${expected}.supabase.co`;
  } catch (err) {
    // Not reported here: the refused booking is reported once at the seam that refuses it, so one refusal is one Sentry event
    // (cubic P2, PR 170). That seam names this cause through supabaseUrlInvalid (cubic P2, PR 175).
    console.warn(`[settings_registry.booking] SUPABASE_URL is not a valid URL; the sandbox database check refuses (${err instanceof Error ? err.name : "unknown"})`);
    return false;
  }
}

/** True when SUPABASE_URL is set but is not a parseable URL. The refusal seams use it to report that cause by name, at error
 *  level, in place of the generic switch-off event, so an operator is pointed at the URL and not at the switch. */
export function supabaseUrlInvalid(): boolean {
  const v = process.env.SUPABASE_URL;
  return typeof v === "string" && v !== "" && !URL.canParse(v);
}

/** Which sandbox condition refused, for the refusal seam's Sentry path: S2 off, no registered sandbox database ref, or an I1
 *  mismatch (including the production ref). Null when sandbox booking is allowed. Checked in bookingAllowed's order. */
export type SandboxRefusalCause = "sandbox_booking_off" | "sandbox_database_unset" | "sandbox_database_production" | "sandbox_database_mismatch";
export function sandboxRefusalCause(switches: BookingSwitches = resolveBookingSwitches()): SandboxRefusalCause | null {
  if (!switches.sandboxCheckoutEnabled) return "sandbox_booking_off";
  if (switches.sandboxDatabaseRef.trim() === "") return "sandbox_database_unset";
  if (switches.sandboxDatabaseRef.trim() === PRODUCTION_SUPABASE_REF) return "sandbox_database_production";
  if (!sandboxDatabaseMatches(switches.sandboxDatabaseRef)) return "sandbox_database_mismatch";
  return null;
}

/** The single booking rule (ADR-0078). Unknown or missing mode refuses. Sandbox needs S2 and I1 and a database that is not the
 *  production ref. Mode is never inferred from the deployment. Live needs S3 only. */
export function bookingAllowed(mode: string | null | undefined, switches: BookingSwitches = resolveBookingSwitches()): boolean {
  // Pure: no event is sent from here. The refusal seam reports, once (absentBookingKey and reportAbsentBookingKey).
  if (mode === "sandbox") return switches.sandboxCheckoutEnabled && sandboxDatabaseMatches(switches.sandboxDatabaseRef);
  if (mode === "live") return switches.liveBookingEnabled;
  return false;
}

// ---------------------------------------------------------------------------
// providers.json — payment providers (route tokens, signature, events, secrets)
// ---------------------------------------------------------------------------
export interface PaymentProviderSetting {
  /** The processor's name as a buyer reads it (the merchant-of-record line on checkout). Falls back to the provider key. */
  display_name?: string;
  /** Who sells to the buyer on this rail. "processor": the provider only takes the payment, and storefront.seller_name is the seller.
   *  "seller_of_record" (the default when absent): the provider sells to the buyer and decides refunds under its own terms. */
  seller_role?: "processor" | "seller_of_record";
  route: string;
  signature_header?: string | null;
  signature_scheme?: string;
  signature_field?: string | null;
  sale_event?: string | null;
  sale_events?: string[];
  refund_events?: string[];
  /** Notices about a dispute or a complaint case. Each one is reported to a person; only a lost dispute ends the sale. */
  dispute_events?: string[];
  live_gate?: string | null;
  checkout_param?: string;
  secret_env?: string;
  api_key_env?: string;
  token_env?: string;
  base_urls?: { sandbox?: string | null; live?: string | null } | null;
  /** The provider's environment, used for its API base. The sale's mode comes from the name of secret_env (ADR-0078); the Whop adapter refuses a value here that is missing, unknown or different. */
  provider_mode?: "live" | "sandbox";
  base_urls_note?: string;
  field_map?: Record<string, unknown> | null;
  status?: string;
  /** Checkout link capability: appends `reference_id=<attribution>` on redirect links (Polar). */
  supports_reference_id?: boolean;
  /** Checkout link capability: query param carrying the attribution reference when not `reference_id` (e.g. Creem `metadata[order_ref]`). */
  order_ref_param?: string | null;
  /** Checkout link capability: query param carrying buyer email prefill (`customer_email`, `user_email`, or null). */
  buyer_email_param?: string | null;
  /** Checkout link capability: query param that, set to 1, stops the buyer from changing the address given in buyer_email_param. */
  buyer_email_lock_param?: string | null;
  /** Shown under the delivery promise on our checkout when the address on the provider's page can differ from the one typed on ours. */
  buyer_email_note?: string | null;
  /** Checkout link capability: appends `metadata[<buyer_consent_metadata_key>]=true|false`. */
  supports_consent_metadata?: boolean;
  /** Checkout link capability: query param carrying internal product id metadata (`metadata[product_id]`). */
  metadata_product_id_param?: string | null;
  /** Checkout link capability: query param carrying the thank-you `success_url` when not already present. */
  success_url_param?: string | null;
  /** Checkout link capability: query param carrying checkout theme mode (`theme=light|dark`). */
  theme_param?: string | null;
  /** Provider-owned external product ID column on `public.products` (e.g. `paddle_product_id`), matched only for this provider. */
  product_id_column?: string | null;
  /** Additional provider-specific alias columns on `public.products` (e.g. Polar sandbox/live columns). */
  extra_product_id_columns?: string[];
  /** Webhook capability: true when a sale event may arrive without inline buyerEmail and resolve it via API/customer lookup. */
  allows_deferred_buyer_email?: boolean;
  /**
   * Launch switch. A provider is fully defined and its code is kept; this flag decides whether it takes sales.
   * Missing or false = off (fail closed). Off providers keep their config and verifier, and the webhook route refuses them.
   */
  enabled?: boolean;
}

// Inline mirror of data/settings/providers.json "payments" section (fallback contract).
export const DEFAULT_PAYMENT_PROVIDERS = {
  lemonsqueezy: {
    enabled: false,
    display_name: "Lemon Squeezy",
    route: "lemonsqueezy",
    signature_header: "x-signature",
    sale_event: "order_created",
    checkout_param: "checkout[custom][product_id]",
    secret_env: "LEMONSQUEEZY_WEBHOOK_SECRET",
    supports_reference_id: false,
    order_ref_param: null,
    buyer_email_param: null,
    supports_consent_metadata: false,
    metadata_product_id_param: null,
    success_url_param: null,
    theme_param: null,
    product_id_column: null,
    allows_deferred_buyer_email: false,
    base_urls: { live: "https://api.lemonsqueezy.com/v1", sandbox: null },
    field_map: {
      product_id: "meta.custom_data.product_id",
      sale_id: "data.id",
      total_cents: "data.attributes.total",
      currency: "data.attributes.currency",
      ts: "data.attributes.created_at",
      email: "data.attributes.user_email",
    },
  },
  payhip: {
    enabled: false,
    display_name: "Payhip",
    route: "payhip",
    signature_header: null,
    signature_field: "signature",
    signature_scheme: "in-payload sha256-hex: body.signature = sha256(Payhip API key) hex — NOT a body HMAC (help.payhip.com/article/115-webhooks, updated 2026-07-22)",
    sale_events: ["paid"],
    refund_events: ["refunded"],
    secret_env: "PAYHIP_WEBHOOK_SECRET",
    supports_reference_id: false,
    order_ref_param: null,
    buyer_email_param: null,
    supports_consent_metadata: false,
    metadata_product_id_param: null,
    success_url_param: null,
    theme_param: null,
    product_id_column: null,
    allows_deferred_buyer_email: false,
    base_urls: { live: "https://payhip.com", sandbox: null },
    field_map: {
      sale_id: "id",
      total_cents: "price",
      currency: "currency",
      ts_epoch_s: "date",
      email: "email",
      product_id: "items[0].product_id",
      refund_amount_minor: "amount_refunded",
      refund_ts_epoch_s: "date_refunded",
      original_ts_epoch_s: "date_created",
    },
  },
  paddle: {
    // Off until its own KYC clears (WAP first). Its route is "paddle". Its redirect link prefills the buyer email (user_email, below); it
    // documents no consent parameter, so a consent given on a Paddle redirect is not carried.
    enabled: false,
    display_name: "Paddle.com",
    route: "paddle",
    signature_header: "paddle-signature",
    sale_event: "transaction.completed",
    secret_env: "PADDLE_WEBHOOK_SECRET",
    supports_reference_id: false,
    order_ref_param: null,
    buyer_email_param: "user_email",
    supports_consent_metadata: false,
    metadata_product_id_param: null,
    success_url_param: null,
    theme_param: null,
    product_id_column: "paddle_product_id",
    allows_deferred_buyer_email: true,
    base_urls: { sandbox: "https://sandbox-api.paddle.com", live: "https://api.paddle.com" },
    field_map: {
      product_id: "data.custom_data.product_id",
      sale_id: "data.id",
      total_cents: "data.details.totals.total",
      currency: "data.currency_code",
      ts_epoch_s: "data.changed_at",
      email: "data.custom_data.email",
    },
  },
  whop: {
    // Phase-one rail (WAP first). Standard Webhooks signature, verified by @whop/sdk/helpers unwrapWebhook.
    // This entry is the sandbox; a deployment that sells live names its live keys and mode in EXPAN_SETTINGS_PROVIDERS. The route is /api/billing/webhook/whop.
    enabled: true,
    route: "whop",
    signature_header: "webhook-signature",
    signature_scheme: "standard-webhooks: webhook-id, webhook-timestamp, webhook-signature (v1 HMAC-SHA256, base64, over id.timestamp.raw body); secret ws_ passed verbatim",
    sale_event: "payment.succeeded",
    // Refund notices the Whop route claims and refuses for manual review (never applied automatically).
    refund_events: ["refund.created", "refund.updated"],
    dispute_events: ["dispute.created", "dispute.updated", "dispute_alert.created", "resolution_center_case.created", "resolution_center_case.updated", "resolution_center_case.decided"],
    secret_env: "WHOP_SANDBOX_WEBHOOK_SECRET",
    api_key_env: "WHOP_SANDBOX_API_KEY",
    base_urls: { sandbox: "https://sandbox-api.whop.com/api/v1", live: "https://api.whop.com/api/v1" },
    // This entry is the sandbox rail. The Whop adapter accepts both provider modes; live is gated by the product checkout_mode match
    // and the booking switch, not by the adapter. Going live needs the founder's go (plan B).
    provider_mode: "sandbox",
    // The merchant-of-record line a buyer reads on checkout.
    display_name: "Whop",
    // docs.whop.com, checkout branding, "Add a known email address": the buyer typed the address twice on our page and the book goes
    // to the address on the payment, so Whop shows that address and does not let it change.
    buyer_email_param: "email",
    buyer_email_lock_param: "email.disabled",
    // Whop's Seller Terms: merchant of record for card rules and settlement only; it must not be presented as the seller.
    seller_role: "processor",
    // A buyer who is signed in to Whop pays with the address of that account, whatever the link says (seen on its test site, 30 December
    // 2026), and the e-book goes to the address on the payment.
    buyer_email_note:
      "Your e-book is sent to the address on the payment page: please make sure that it is this one, above all if you are signed in to Whop.",
    // Payment object (SDK types/Payment.d.ts). total is a Money object: amount is a major-unit decimal string
    // ("10.50" = ten dollars, per SDK types/Money.d.ts), currency is lowercase ISO 4217.
    field_map: {
      sale_id: "data.id",
      // Sale amount is net pre-tax revenue = total minus tax, as whop.adapter.ts books it: Whop collects and remits VAT as merchant of record, so tax is not revenue.
      // Settlement currency must be USD on subtotal and total. presentment_* is the buyer's own currency (any ISO 4217 code).
      subtotal_amount: "data.subtotal.amount",
      subtotal_currency: "data.subtotal.currency",
      total_amount: "data.total.amount",
      total_currency: "data.total.currency",
      total_decimals: "data.total.decimals",
      usd_total_amount: "data.usd_total.amount",
      tax_amount: "data.tax_amount.amount",
      tax_currency: "data.tax_amount.currency",
      tax_behavior: "data.tax_behavior",
      presentment_total_amount: "data.presentment_total.amount",
      presentment_total_currency: "data.presentment_total.currency",
      presentment_total_decimals: "data.presentment_total.decimals",
      presentment_tax_amount: "data.presentment_tax_amount.amount",
      billing_country: "data.billing_address.country",
      paid_at: "data.paid_at",
      quote_id: "data.quote_id",
      email: "data.customer_email",
      product_id: "data.product_id",
    },
  },
  fastspring: {
    enabled: false,
    display_name: "FastSpring",
    route: "fastspring",
    signature_header: "x-fs-signature",
    signature_scheme: "hmac-sha256-base64: `x-fs-signature` = base64(HMAC-SHA256(raw_body, secret)) (developer.fastspring.com/reference/message-security)",
    sale_events: ["order.completed"],
    refund_events: ["return.created"],
    live_gate: "data.live",
    secret_env: "FASTSPRING_WEBHOOK_SECRET",
    supports_reference_id: false,
    order_ref_param: null,
    buyer_email_param: null,
    supports_consent_metadata: false,
    metadata_product_id_param: null,
    success_url_param: null,
    theme_param: null,
    product_id_column: null,
    allows_deferred_buyer_email: false,
    base_urls: { live: "https://api.fastspring.com", sandbox: null },
    field_map: {
      sale_id: "data.id",
      reference: "data.reference",
      total: "data.total",
      currency: "data.currency",
      ts_ms: "data.changed",
      email: "data.customer.email",
      product_id: "data.items[0].product",
      refund_id: "data.return",
      refund_sale_id: "data.original.order",
      refund_total: "data.totalReturn",
      refund_original_total: "data.original.total",
      refund_ts_ms: "data.changed",
    },
  },
  polar: {
    enabled: false,
    display_name: "Polar",
    route: "polar",
    signature_header: "webhook-signature",
    signature_scheme: "standard-webhooks: HMAC-SHA256 over `${webhook-id}.${webhook-timestamp}.${raw_body}`, base64; whsec_ secrets created on/after 2026-09-08 = base64-decoded, older = UTF-8 bytes of full string",
    sale_events: ["order.created", "order.paid"],
    refund_events: ["refund.created"],
    secret_env: "POLAR_WEBHOOK_SECRET",
    token_env: "POLAR_ACCESS_TOKEN",
    supports_reference_id: true,
    order_ref_param: null,
    buyer_email_param: "customer_email",
    supports_consent_metadata: false,
    metadata_product_id_param: null,
    success_url_param: null,
    theme_param: "theme",
    product_id_column: null,
    extra_product_id_columns: ["polar_product_id_sandbox", "polar_product_id_live"],
    allows_deferred_buyer_email: false,
    base_urls: { sandbox: "https://sandbox-api.polar.sh/v1", live: "https://api.polar.sh/v1" },
    field_map: {
      product_id: "data.product_id",
      sale_id: "data.id",
      total_cents: "data.total_amount",
      currency: "data.currency",
      ts: "data.created_at",
      email: "data.customer.email",
      refund_sale_id: "data.order_id",
      refund_ts: "data.created_at",
      attribution_id: "data.metadata.reference_id",
    },
  },
  creem: {
    display_name: "Creem",
    // Defined so the registry knows Creem. Off until the founder approves it as a launch rail (routing.ts sets it off).
    // ON only when this entry says enabled true in providers.json AND payments/config/routing.ts switches it on. Change both.
    enabled: false,
    route: "creem",
    signature_header: "creem-signature",
    sale_event: "checkout.completed",
    secret_env: "CREEM_WEBHOOK_SECRET",
    supports_reference_id: false,
    order_ref_param: "metadata[order_ref]",
    buyer_email_param: null,
    supports_consent_metadata: true,
    metadata_product_id_param: "metadata[product_id]",
    success_url_param: "success_url",
    theme_param: "theme",
    product_id_column: null,
    allows_deferred_buyer_email: false,
    field_map: {
      product_id: "data.order.product",
      sale_id: "data.order.id",
      total_cents: "data.order.amount_paid",
      total_cents_fallback: "data.order.amount",
      currency: "data.order.currency",
      email: "data.customer.email",
      attribution_id: "data.metadata.order_ref",
    },
  },
  fungies: {
    // Off until the founder approves Fungies as a launch rail. Its verifier stays wired so it can be switched on.
    enabled: false,
    display_name: "Fungies",
    route: "fungies",
    signature_header: "x-fngs-signature",
    signature_scheme:
      "hmac-sha256-hex: `x-fngs-signature: sha256_<hex>` = HMAC-SHA256(raw_body, webhook_secret) hex (docs.fungies.io/developers/webhooks/setup, verified 2026-09-15)",
    sale_events: ["payment_success"],
    secret_env: "FUNGIES_WEBHOOK_SECRET",
    supports_reference_id: false,
    order_ref_param: null,
    buyer_email_param: null,
    supports_consent_metadata: false,
    metadata_product_id_param: null,
    success_url_param: null,
    theme_param: null,
    product_id_column: null,
    allows_deferred_buyer_email: false,
    base_urls: { sandbox: "https://api.stage.fungies.net/v0", live: "https://api.fungies.io/v0" },
    base_urls_note: "TLD split verified 2026-09-15: prod api.fungies.io vs sandbox api.stage.fungies.NET (docs.fungies.io/api-reference/introduction + stage-hosted OpenAPI)",
    field_map: {
      sale_id: "data.payment.id",
      total_cents: "data.payment.value",
      currency: "data.payment.currency",
      ts_ms: "data.payment.createdAt",
      email: "data.user.email",
      custom_fields_product_id: "product_id",
      product_internal_id: "items[].product.internalId",
      product_id: "items[].product.id",
    },
  },
} satisfies Record<string, PaymentProviderSetting>;

/** Every provider in the inline defaults, switched off. Used when providers.json is missing or cannot be used. */
export function allProvidersOff(): Record<string, PaymentProviderSetting> {
  return Object.fromEntries(Object.entries(DEFAULT_PAYMENT_PROVIDERS).map(([name, s]) => [name, { ...s, enabled: false }]));
}

// Providers whose providers.json entry is malformed. They are forced OFF by applyLaunchSwitches, whatever the routing config says
// (fail closed: a malformed entry must never switch a provider on). Cleared at the start of loadPaymentProviders, not by
// parsePaymentProviders, so direct calls to the exported parser accumulate into the same set.
const malformedProviders = new Set<string>();

/** Normalises a providers.json "payments" map. A non-object entry is reported and dropped (it is not in the output). A
 *  non-boolean `enabled` is reported, and the entry is forced OFF (see malformedProviders); applyLaunchSwitches then decides
 *  the catalogue result. This function adds no provider the file lacks: applyLaunchSwitches forces an absent catalogue
 *  provider OFF (entry_absent).
 */
export function parsePaymentProviders(payments: Record<string, unknown>): Record<string, PaymentProviderSetting> {
  const out: Record<string, PaymentProviderSetting> = {};
  for (const [name, value] of Object.entries(payments)) {
    if (name === "__proto__") {
      registryFault("providers.json has a __proto__ key — ignored (fail closed)", "error", "entry_proto_key", providerLabel(name));
      continue;
    }
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      malformedProviders.add(name);
      registryFault(`providers.json '${providerLabel(name)}' is not an object — it is OFF (fail closed)`, "error", "entry_not_object", providerLabel(name));
      continue;
    }
    const setting = value as PaymentProviderSetting;
    if (typeof setting.enabled !== "boolean") {
      malformedProviders.add(name);
      registryFault(`providers.json '${providerLabel(name)}.enabled' is missing or not a boolean — it is OFF (fail closed)`, "error", "enabled_not_boolean", providerLabel(name));
      out[name] = { ...setting, enabled: false };
    } else {
      out[name] = setting;
    }
  }
  return out;
}

const SAFE_COLUMN_RE = /^[a-z][a-z0-9_]{0,63}$/;

/** A provider name taken from providers.json is file content. A name that is not a safe identifier is reported by length only,
 *  so a secret written as a key never reaches a message or a Sentry tag. */
function providerLabel(name: string): string {
  return SAFE_COLUMN_RE.test(name) ? name : `(non-identifier provider name, length ${name.length})`;
}
const isPlainObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
// Own-property lookup: a provider name such as "constructor" must not read Object.prototype.
function ownOf<T>(obj: Record<string, T>, key: string): T | undefined {
  return Object.prototype.hasOwnProperty.call(obj, key) ? obj[key] : undefined;
}
const kindOf = (v: unknown): string => (v === null ? "null" : Array.isArray(v) ? "array" : typeof v);

// Overlays a providers.json entry on its catalogue descriptor, merging nested objects key by key. These rules are the
// registry's own; they deliberately differ from JSON Merge Patch (RFC 7396), where null deletes a member. Here:
// - a key the file omits, or sets to null, keeps the catalogue value; when the catalogue value is non-null it is collected as inherited;
// - a value whose kind (string, number, boolean, array, object) differs from a non-null catalogue value is rejected;
// - a value for a catalogue-null field must be a string;
// - a key the catalogue does not define is rejected, so a typo is never a silent no-op.
// Rejected and inherited keys are collected so the caller reports them.
function overlayDescriptor(
  base: Record<string, unknown>,
  file: Record<string, unknown>,
  path: string,
  inherited: string[],
  rejected: string[],
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...base };
  for (const key of Object.keys(base)) {
    const at = path ? `${path}.${key}` : key;
    const v = file[key];
    // A catalogue null inherited by a missing file key is not a lost setting (the catalogue has no value there), so it is not
    // reported. Without this, every providers.json entry that omits a catalogue-null field would warn on that field.
    if ((v === undefined || v === null) && base[key] !== null && base[key] !== undefined) inherited.push(at);
  }
  for (const [key, v] of Object.entries(file)) {
    const at = path ? `${path}.${key}` : key;
    if (!Object.prototype.hasOwnProperty.call(base, key)) {
      // A key that is not a safe identifier is reported by length only: a key is file content, so a secret written as a key is not echoed.
      const label = SAFE_COLUMN_RE.test(key) ? at : `${path ? `${path}.` : ""}(non-identifier key, length ${key.length})`;
      rejected.push(`${label} (not a field the catalogue defines)`);
      continue;
    }
    if (v === undefined || v === null) continue;
    const b = base[key];
    if (isPlainObject(v) && isPlainObject(b)) {
      out[key] = overlayDescriptor(b, v, at, inherited, rejected);
      continue;
    }
    // A non-null catalogue value fixes the kind (string, number, boolean, array, object). A catalogue-null field accepts only a
    // string. Objects merge key by key, and a key the catalogue does not define is rejected.
    // A base URL is a URL: a non-HTTPS or malformed value is rejected, so a cleartext base URL is rejected.
    if ((at === "base_urls" || at.startsWith("base_urls.")) && !isHttpsUrl(v)) {
      rejected.push(at);
      continue;
    }
    // A blank string says nothing, and would switch a checkout field off without a word: the catalogue value stays.
    const blank = key !== "display_name" && typeof v === "string" && v.trim() === ""; // display_name has its own report
    const accepted = !blank && (b === undefined || b === null ? typeof v === "string" : kindOf(v) === kindOf(b));
    if (!accepted) {
      rejected.push(at);
      continue;
    }
    out[key] = v;
  }
  return out;
}

// Every registry fault goes through the one fault reporter: console always, Sentry when the host initialises it.
// Only web/ initialises Sentry, so the CLI scripts that import this registry report to the console only (see src/infrastructure/fault_reporter.ts).
/**
 * The buyer link origin for this deployment (audit H7, 2026-12-19). Env DELIVERY_DOWNLOAD_ORIGIN wins over the settings value,
 * so the separate sandbox deployment can point download and thank-you links at its own host without its own global.json. A
 * sandbox deployment (one that names a sandbox database, PAYMENTS_SANDBOX_DATABASE_REF) that would still send buyers the live
 * origin is reported as an error: its links would open the live project, which has no record of a sandbox sale.
 */
function deliveryOriginFor(fromSettings: string, liveDefault: string, sandboxRegistryRef = ""): string {
  let origin = fromSettings;
  const fromEnv = process.env.DELIVERY_DOWNLOAD_ORIGIN?.trim();
  if (fromEnv) {
    const host = httpsOriginHost(fromEnv);
    if (host !== null) origin = `https://${host}`;
    else registryFault("DELIVERY_DOWNLOAD_ORIGIN is not an https origin with a valid host only — ignored", "error", "delivery_origin_env_invalid");
  }
  if (isPayHost(httpsOriginHost(origin))) {
    registryFault(`the buyer link origin ${origin} is a checkout host, which serves no download page; using ${liveDefault}`, "error", "delivery_origin_is_pay_host");
    origin = liveDefault;
  }
  // The same sandbox ref resolveBookingSwitches reads: the env var first, then payments.sandbox_database_ref.
  const envRef = (process.env.PAYMENTS_SANDBOX_DATABASE_REF ?? "").trim();
  const sandboxRef = envRef !== "" ? envRef : sandboxRegistryRef.trim();
  if (sandboxRef !== "" && isLiveBuyerHost(httpsOriginHost(origin))) {
    registryFault(
      `a sandbox deployment sends buyers the live download origin ${liveDefault}; set DELIVERY_DOWNLOAD_ORIGIN to this deployment's own host`,
      "error",
      "delivery_origin_live_on_sandbox",
    );
  }
  return origin;
}

/**
 * The origin for a link a buyer receives (download email, thank-you return), or null when this deployment must not send one.
 * A deployment running on its registered sandbox database (sandboxDatabaseMatches) sends only the origin named by its own
 * DELIVERY_DOWNLOAD_ORIGIN, and never the live host: the live project has no record of a sandbox sale. The settings value is not
 * trusted there, because it can be the live one under any name. The condition is the database in use, not the sandbox ref alone, so
 * a stray ref on the live project never stops live delivery. It refuses the link and not the registry load, because a throw at
 * import would take down every page of the deployment over one missing variable.
 */
export function buyerLinkOrigin(): string | null {
  if (!onSandboxDatabase()) return GLOBAL.delivery.download_origin;
  const host = httpsOriginHost((process.env.DELIVERY_DOWNLOAD_ORIGIN ?? "").trim());
  return host === null || isLiveBuyerHost(host) || isPayHost(host) ? null : `https://${host}`;
}

/** True when this deployment runs on its registered sandbox database (env ref first, then the settings ref). */
export function onSandboxDatabase(): boolean {
  const sandboxRef = (process.env.PAYMENTS_SANDBOX_DATABASE_REF ?? "").trim() || GLOBAL.payments.sandbox_database_ref;
  return sandboxDatabaseMatches(sandboxRef.toLowerCase());
}

/** A checkout host (ADR 0061). It answers 404 to every download and thank-you page, so it can never be a buyer link origin. */
function isPayHost(host: string | null): boolean {
  return host === PAY_HOST || host === PAY_TEST_HOST;
}

/** The live buyer host, with or without www (both serve the live site). */
function isLiveBuyerHost(host: string | null): boolean {
  return host !== null && host.replace(/^www\./, "") === httpsOriginHost(DEFAULT_GLOBAL.delivery.download_origin);
}

/** The lowercased host of an https origin with no path, port, query or credentials, when every DNS label is valid; else null. */
function httpsOriginHost(raw: string): string | null {
  // Scheme and host are case-insensitive (RFC 3986 section 3.1 and 3.2.2), so HTTPS://EXPANPRESS.COM is still the live host.
  if (!/^https:\/\/[a-z0-9.-]+\/?$/i.test(raw)) return null;
  // A trailing dot is the same host (the DNS root), so it is dropped before the comparison.
  const host = raw.replace(/^https:\/\//i, "").replace(/\/$/, "").replace(/\.$/, "").toLowerCase();
  const label = /^(?!-)[a-z0-9-]{1,63}(?<!-)$/;
  const labels = host.split(".");
  return host.length <= 253 && labels.length >= 2 && labels.every((l) => label.test(l)) ? host : null;
}

function registryFault(message: string, level: "error" | "warning", path: string, provider?: string): void {
  reportPaymentFault(new Error(message), {
    area: "settings_registry.providers",
    level,
    tags: { path, ...(provider ? { provider } : {}) },
  });
}

// A provider is ON only when BOTH providers.json and the tracked routing config (payments/config/routing.ts) say ON (fail closed).
// A providers.json enabled:false keeps a routing-on provider OFF, and a routing-off provider stays OFF whatever the file says. A
// disagreement is reported (switch_disagrees) and the result is OFF. A malformed entry is OFF (see malformedProviders). A provider
// with no providers.json entry is OFF, because the file does not say ON (reported as entry_absent). A provider with no switch is OFF, and reported.
function applyLaunchSwitches(map: Record<string, PaymentProviderSetting>): Record<string, PaymentProviderSetting> {
  const catalogue = DEFAULT_PAYMENT_PROVIDERS as Record<string, PaymentProviderSetting>;
  const out: Record<string, PaymentProviderSetting> = { ...map };
  // Catalogue providers the file leaves out. Reported once, after the loop, as a single fault.
  const absent: string[] = [];
  // Every catalogue provider is visited too, so a catalogue provider with no switch is reported (switch_missing). A file-only entry
  // with no descriptor is deleted (not applied) and reported (descriptor_missing).
  for (const name of Array.from(new Set([...Object.keys(map), ...Object.keys(PAYMENT_PROVIDER_SWITCHES), ...Object.keys(catalogue)]))) {
    const sw = ownOf(PAYMENT_PROVIDER_SWITCHES, name);
    // Capabilities default to the catalogue. A providers.json entry overrides the fields it sets (nested objects merge key by
    // key). A non-null catalogue field the file omits or nulls keeps its catalogue value and is reported; a wrong-typed value is rejected and
    // reported. The on/off value is ON only when the providers.json enabled flag and the routing switch are both true (see the rule above).
    const fileEntry = ownOf(map, name);
    const catalogueEntry = ownOf(catalogue, name);
    const inherited: string[] = [];
    const rejected: string[] = [];
    let base: PaymentProviderSetting | undefined;
    if (fileEntry && catalogueEntry) {
      base = overlayDescriptor(
        catalogueEntry as unknown as Record<string, unknown>,
        fileEntry as unknown as Record<string, unknown>,
        "",
        inherited,
        rejected,
      ) as unknown as PaymentProviderSetting;
    } else if (fileEntry) {
      // Without a catalogue descriptor no field can be checked, so the entry is not applied at all (fail closed).
      registryFault(`providers.json '${providerLabel(name)}' has no catalogue descriptor — not applied`, "error", "descriptor_missing", providerLabel(name));
      delete out[name];
      base = undefined;
    } else {
      // The file is present but leaves this provider out: its descriptor comes from the catalogue. Reported, not silent.
      // A malformed entry is reported as such (entry_not_object or enabled_not_boolean), not as absent.
      if (catalogueEntry && !malformedProviders.has(name)) absent.push(name);
      base = catalogueEntry ? { ...catalogueEntry } : undefined;
    }
    if (base) {
      const pc = base.product_id_column;
      if (typeof pc === "string" && !SAFE_COLUMN_RE.test(pc)) {
        registryFault(`providers.json '${providerLabel(name)}.product_id_column' is not a safe column name (length ${pc.length}) — catalogue value kept`, "error", "product_id_column_invalid", providerLabel(name));
        base = { ...base, product_id_column: catalogueEntry?.product_id_column ?? null };
      }
      const extra = base.extra_product_id_columns ?? [];
      const badExtra = extra.filter((c) => !(typeof c === "string" && SAFE_COLUMN_RE.test(c)));
      if (badExtra.length > 0) {
        registryFault(`providers.json '${providerLabel(name)}.extra_product_id_columns' has ${badExtra.length} unsafe name(s) (dropped; values not reported)`, "error", "extra_column_invalid", providerLabel(name));
        base = { ...base, extra_product_id_columns: extra.filter((c) => typeof c === "string" && SAFE_COLUMN_RE.test(c)) };
      }
      if (typeof base.display_name === "string" && base.display_name.trim() === "") {
        registryFault(`providers.json '${providerLabel(name)}.display_name' is blank — catalogue value kept`, "error", "display_name_blank", providerLabel(name));
        base = { ...base, display_name: catalogueEntry?.display_name };
      }
      if (base.seller_role !== undefined && base.seller_role !== "processor" && base.seller_role !== "seller_of_record") {
        registryFault(`providers.json '${providerLabel(name)}.seller_role' is not processor or seller_of_record — catalogue value kept`, "error", "seller_role_invalid", providerLabel(name));
        base = { ...base, seller_role: catalogueEntry?.seller_role };
      }
    }
    if (rejected.length > 0) {
      registryFault(`providers.json '${providerLabel(name)}' has values rejected (wrong type, not a catalogue field, or a non-HTTPS base URL): ${rejected.join(", ")}`, "error", "catalogue_field_type_mismatch", providerLabel(name));
    }
    if (!sw) {
      registryFault(`provider '${providerLabel(name)}' has no switch in payments/config/routing.ts — OFF (fail closed)`, "error", "switch_missing", providerLabel(name));
      if (base) out[name] = { ...base, enabled: false };
      else delete out[name];
      continue;
    }
    if (!base) {
      registryFault(`provider '${providerLabel(name)}' has a switch but no descriptor — OFF (fail closed)`, "error", "descriptor_missing", providerLabel(name));
      delete out[name];
      continue;
    }
    // A malformed entry was already reported and is OFF below; its enabled value is not compared again (cubic P2, PR 170).
    if (fileEntry && !malformedProviders.has(name) && fileEntry.enabled !== sw.enabled) {
      registryFault(
        `providers.json '${providerLabel(name)}.enabled' (${String(fileEntry.enabled)}) disagrees with payments/config/routing.ts (${sw.enabled}) — a provider is ON only when both say ON, so it is OFF`,
        "error",
        "switch_disagrees",
        providerLabel(name),
      );
    }
    // ON only when the file entry says ON and the routing config says ON. A provider with no file entry does not say ON, so it is
    // OFF (fail closed). A malformed entry is OFF whatever the routing config says.
    const fileSaysOn = fileEntry !== undefined && fileEntry.enabled === true;
    // The malformed check is defence in depth: parsePaymentProviders already makes a malformed entry's enabled flag false.
    const on = !malformedProviders.has(name) && fileSaysOn && sw.enabled === true;
    out[name] = { ...base, enabled: on };
    // Reported only for an ON provider: an inherited catalogue field matters where a rail takes money. Reporting every OFF provider's
    // omitted fields on every cold start was noise, and it buried the reports that need action.
    if (on && inherited.length > 0) {
      registryFault(`providers.json '${providerLabel(name)}' omits or nulls catalogue fields: ${inherited.join(", ")}`, "warning", "catalogue_field_inherited", providerLabel(name));
    }
  }
  if (absent.length > 0) {
    registryFault(`providers.json has no entry for ${absent.length} provider(s) (${absent.join(", ")}) — the catalogue descriptor is used, and they are OFF (no file entry)`, missingSettingsLevel(), "entry_absent");
  }
  return out;
}

function loadPaymentProviders(): Record<string, PaymentProviderSetting> {
  malformedProviders.clear();
  const read = readRegistryResult("providers.json");
  if (read.kind === "missing") {
    // A missing providers.json turns every provider OFF in every environment (fail closed). The catalogue is not a stand-in for the
    // file: no provider is ON without an entry that says ON. The fault is an error in production and a warning elsewhere.
    registryFault("providers.json is missing: ALL providers OFF (fail closed)", missingSettingsLevel(), "file_missing");
    return allProvidersOff();
  }
  if (read.kind === "invalid") {
    registryFault("providers.json exists but cannot be used — ALL providers OFF (fail closed)", "error", "file_invalid");
    return allProvidersOff();
  }
  const payments = read.data["payments"];
  if (!payments || typeof payments !== "object" || Array.isArray(payments)) {
    registryFault("providers.json has no usable 'payments' section — ALL providers OFF (fail closed)", "error", "payments_section_missing");
    return allProvidersOff();
  }
  return applyLaunchSwitches(parsePaymentProviders(payments as Record<string, unknown>));
}

export const PAYMENT_PROVIDERS: Record<string, PaymentProviderSetting> = loadPaymentProviders();

export function paymentProviderSetting(name: string): PaymentProviderSetting | undefined {
  return ownOf(PAYMENT_PROVIDERS, name);
}

/** Buyer-facing processor name for the Merchant of Record line on checkout (registry display_name, falling back to default or key). */
export function paymentProviderDisplayName(name: string): string {
  const defaults = DEFAULT_PAYMENT_PROVIDERS as Record<string, PaymentProviderSetting>;
  const raw = paymentProviderSetting(name)?.display_name ?? defaults[name]?.display_name;
  return typeof raw === "string" && raw.trim() !== "" ? raw.trim() : name;
}

/** True when the provider only processes the payment, so storefront.seller_name is the seller (registry seller_role). */
export function sellerIsUs(provider: string): boolean {
  const defaults = DEFAULT_PAYMENT_PROVIDERS as Record<string, PaymentProviderSetting>;
  return (paymentProviderSetting(provider)?.seller_role ?? defaults[provider]?.seller_role) === "processor";
}

/**
 * What the buyer must know about the address on the provider's page, because the sale is delivered to that one. The provider's own note
 * (buyer_email_note, Whop), or a request to type the address again when its link cannot carry it (buyer_email_param is null).
 * Null when the provider shows the typed address.
 */
export function emailAgainLine(provider: string | null): string | null {
  const setting = provider ? paymentProviderSetting(provider) : undefined;
  if (setting?.buyer_email_note) return setting.buyer_email_note;
  return setting?.buyer_email_param ? null : "On the payment page, please type this same address again: your e-book is sent to the address you give there.";
}

/** The seller line on checkout for the one provider that takes the order. */
export function checkoutSellerLine(provider: string): string {
  const name = paymentProviderDisplayName(provider);
  const seller = sellerIsUs(provider)
    ? `Sold by ${GLOBAL.storefront.seller_name}. ${name} processes your payment.`
    : `Your order is processed by ${name}, which acts as Merchant of Record.`;
  return `${seller} Any sales tax or VAT added to your order is shown before you pay.`;
}

/** The refund line on checkout. A null provider means none or several usable rails, so the seller is not known yet. */
export function checkoutRefundLine(provider: string | null): string {
  const offer = `Full refund within ${GLOBAL.delivery.refund_window_days} days, for any reason`;
  if (provider === null) return `${offer}, subject to the payment provider's rules.`;
  if (sellerIsUs(provider)) return `${offer}, subject to ${paymentProviderDisplayName(provider)}'s payment rules.`;
  const name = paymentProviderDisplayName(provider);
  return `${offer}, subject to ${name}'s buyer terms. ${name} has the final say as Merchant of Record.`;
}

/** The buyer-facing format of a product, from the extension of the release file the buyer receives. */
export function productFormatLabel(releasePath: string | null | undefined): string {
  const ext = /\.([a-z0-9]{1,10})$/i.exec(releasePath ?? "")?.[1]?.toLowerCase();
  const { format_labels, format_label_default } = GLOBAL.storefront;
  return (ext && Object.hasOwn(format_labels, ext) ? format_labels[ext] : undefined) ?? format_label_default;
}

/** Provider-specific external product-id column on `public.products` (`product_id_column`), if any. */
export function paymentProviderProductIdColumn(name: string): string | null {
  const defaults = DEFAULT_PAYMENT_PROVIDERS as Record<string, PaymentProviderSetting>;
  const col = paymentProviderSetting(name)?.product_id_column ?? defaults[name]?.product_id_column;
  return typeof col === "string" && SAFE_COLUMN_RE.test(col) ? col : null;
}

/** Provider-specific external product-id columns (primary `product_id_column` + any `extra_product_id_columns`). */
export function paymentProviderProductIdColumns(name: string): string[] {
  const defaults = DEFAULT_PAYMENT_PROVIDERS as Record<string, PaymentProviderSetting>;
  const primary = paymentProviderProductIdColumn(name);
  const extra = paymentProviderSetting(name)?.extra_product_id_columns ?? defaults[name]?.extra_product_id_columns ?? [];
  const out: string[] = [];
  if (primary) out.push(primary);
  for (const col of extra) {
    if (typeof col === "string" && SAFE_COLUMN_RE.test(col) && !out.includes(col)) out.push(col);
  }
  return out;
}

/** True when a provider may send sale webhooks without an inline buyerEmail (resolved later via API/lookup). */
export function allowsDeferredBuyerEmail(name: string): boolean {
  const defaults = DEFAULT_PAYMENT_PROVIDERS as Record<string, PaymentProviderSetting>;
  const setting = paymentProviderSetting(name) ?? defaults[name];
  return setting?.allows_deferred_buyer_email === true;
}

/** Field map for a provider (registry `field_map` with inline default fallback). */
export function paymentProviderFieldMap(name: string): Record<string, string | undefined> {
  const defaults = DEFAULT_PAYMENT_PROVIDERS as Record<string, PaymentProviderSetting>;
  const fm = paymentProviderSetting(name)?.field_map ?? defaults[name]?.field_map;
  return (fm && typeof fm === "object" && !Array.isArray(fm) ? fm : {}) as Record<string, string | undefined>;
}

/** Reads a configured field from a webhook payload using `PAYMENT_PROVIDERS[provider].field_map[fieldKey]`. */
export function readProviderField(payload: unknown, provider: string, fieldKey: string): unknown {
  return getPath(payload, paymentProviderFieldMap(provider)[fieldKey]);
}

/** True only for a provider that is defined AND switched on. Use this for anything that takes or routes a sale. */
export function isEnabledPaymentProvider(name: string): boolean {
  return isRegisteredPaymentProvider(name) && ownOf(PAYMENT_PROVIDERS, name)?.enabled === true;
}

export function isRegisteredPaymentProvider(name: string): boolean {
  return Object.prototype.hasOwnProperty.call(PAYMENT_PROVIDERS, name);
}

// ---------------------------------------------------------------------------
// providers.json "data" section — non-payment API providers (hikerapi, youtube,
// decodo, openrouter). Inline mirror of the committed registry (fallback contract).
// ---------------------------------------------------------------------------
export interface DataProviderSetting {
  base?: string;
  auth_header?: string;
  key_env?: string;
  auth_env?: string;
  endpoints?: Record<string, string>;
  comments_quota_per_100?: number;
  scraping_endpoint?: string;
  chat?: string;
}

const DEFAULT_DATA_PROVIDERS: Record<string, DataProviderSetting> = {
  hikerapi: {
    base: "https://api.hikerapi.com",
    auth_header: "x-access-key",
    key_env: "HIKERAPI_API_KEY",
    endpoints: { user_by_username: "/v1/user/by/username", medias_chunk: "/v1/user/medias/chunk" },
  },
  youtube: {
    base: "https://www.googleapis.com/youtube/v3",
    key_env: "YOUTUBE_API_KEY",
    endpoints: { videos: "/videos", channels: "/channels" },
    comments_quota_per_100: 1,
  },
  decodo: {
    scraping_endpoint: "https://scraper-api.decodo.com/v2/scrape",
    auth_env: "DECODO_SCRAPING_API_AUTH",
  },
  openrouter: {
    chat: "https://openrouter.ai/api/v1/chat/completions",
    key_env: "OPENROUTER_API_KEY",
  },
};

function loadDataProviders(): Record<string, DataProviderSetting> {
  const raw = readRegistryFile("providers.json");
  if (raw) {
    const data = raw["data"];
    if (data && typeof data === "object" && !Array.isArray(data)) {
      return data as Record<string, DataProviderSetting>;
    }
    // A present non-object is reported and the inline providers are used. An absent or null data section is silent.
    if (data !== undefined && data !== null) faultFallback("providers.json", "section data is not an object");
  }
  return DEFAULT_DATA_PROVIDERS;
}

export const DATA_PROVIDERS: Record<string, DataProviderSetting> = loadDataProviders();

export function dataProviderSetting(name: string): DataProviderSetting | undefined {
  return DATA_PROVIDERS[name];
}

/** Allowed sale currencies (global.json payments.allowed_currencies; default USD-only). */
export function allowedCurrencies(): string[] {
  const list = GLOBAL.payments.allowed_currencies;
  return Array.isArray(list) && list.length > 0 ? list.map(String) : ["USD"];
}

export function isAllowedCurrency(currency: string): boolean {
  return allowedCurrencies().map((c) => c.toUpperCase()).includes(String(currency).toUpperCase());
}

function parseVoiceTempos(
  raw: unknown,
  fallback: Record<string, number>,
): { entries: Record<string, number>; valid: boolean } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { entries: fallback, valid: false };
  }
  const keys = Object.keys(raw);
  if (keys.length > VOICE_NARRATION_LIMITS.voice_tempos_max_entries) {
    return { entries: fallback, valid: false };
  }
  const { min, max } = VOICE_NARRATION_LIMITS.tempo;
  const parsed: Record<string, number> = {};
  for (const key of keys) {
    if (key.trim() === "" || key === "__proto__" || key === "constructor" || key === "prototype") {
      return { entries: fallback, valid: false };
    }
    const val = (raw as Record<string, unknown>)[key];
    if (typeof val !== "number" || !Number.isFinite(val) || val < min || val > max) {
      return { entries: fallback, valid: false };
    }
    parsed[key.trim()] = val;
  }
  return { entries: parsed, valid: true };
}

function parseVoiceNarrationLexicon(
  raw: unknown,
  fallback: VoiceNarrationLexiconEntry[],
): { entries: VoiceNarrationLexiconEntry[]; valid: boolean } {
  if (!Array.isArray(raw) || raw.length > VOICE_NARRATION_LIMITS.lexicon_max_entries) {
    return { entries: fallback, valid: false };
  }
  const entries: VoiceNarrationLexiconEntry[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      return { entries: fallback, valid: false };
    }
    const entry = item as Record<string, unknown>;
    if (typeof entry.pattern !== "string" || entry.pattern.trim() === "" || typeof entry.replacement !== "string") {
      return { entries: fallback, valid: false };
    }
    if ("flags" in entry && entry.flags !== undefined) {
      if (typeof entry.flags !== "string" || !/^[gi]*$/i.test(entry.flags)) {
        return { entries: fallback, valid: false };
      }
      entries.push({ pattern: entry.pattern, flags: entry.flags, replacement: entry.replacement });
    } else {
      entries.push({ pattern: entry.pattern, replacement: entry.replacement });
    }
  }
  return { entries, valid: true };
}

export function loadVoiceNarrationSection(raw: unknown): VoiceNarrationSettings {
  const defaults = DEFAULT_GLOBAL.voice_narration;
  if (raw === undefined) return defaults;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    faultFallback("global.json", "invalid voice_narration section (expected object)");
    return defaults;
  }
  const rec = raw as Record<string, unknown>;
  const fallbacks: string[] = [];
  const strField = (
    key:
      | "env_key_name"
      | "model"
      | "default_voice_id"
      | "default_voice_name"
      | "fallback_female_voice_id"
      | "fallback_female_voice_name"
      | "opus_codec",
  ): string => {
    if (!(key in rec)) return defaults[key];
    const v = rec[key];
    if (typeof v === "string" && v.trim() !== "") return v.trim();
    fallbacks.push(key);
    return defaults[key];
  };
  let opusVbr: VoiceNarrationSettings["opus_vbr"] = defaults.opus_vbr;
  if ("opus_vbr" in rec) {
    if (rec.opus_vbr === "on" || rec.opus_vbr === "off" || rec.opus_vbr === "constrained") {
      opusVbr = rec.opus_vbr;
    } else {
      fallbacks.push("opus_vbr");
    }
  }
  let masterFilter = defaults.master_filter;
  if ("master_filter" in rec) {
    const rawFilter = rec.master_filter;
    if (typeof rawFilter === "string" && !/[\r\n\0]/.test(rawFilter)) {
      masterFilter = rawFilter.trim();
    } else {
      fallbacks.push("master_filter");
    }
  }
  let lexicon = defaults.lexicon;
  if ("lexicon" in rec) {
    const parsedLexicon = parseVoiceNarrationLexicon(rec.lexicon, defaults.lexicon);
    if (parsedLexicon.valid) {
      lexicon = parsedLexicon.entries;
    } else {
      fallbacks.push("lexicon");
    }
  }
  let voiceTempos = defaults.voice_tempos;
  if ("voice_tempos" in rec) {
    const parsedTempos = parseVoiceTempos(rec.voice_tempos, defaults.voice_tempos);
    if (parsedTempos.valid) {
      voiceTempos = parsedTempos.entries;
    } else {
      fallbacks.push("voice_tempos");
    }
  }
  const numField = (key: VoiceNarrationNumericKey, intOnly: boolean): number => {
    if (!(key in rec)) return defaults[key];
    const v = rec[key];
    const { min, max } = VOICE_NARRATION_LIMITS[key];
    const ok = intOnly ? intInRange(v, min, max) : typeof v === "number" && Number.isFinite(v) && v >= min && v <= max;
    if (ok) return v as number;
    fallbacks.push(key);
    return defaults[key];
  };
  const out: VoiceNarrationSettings = {
    env_key_name: strField("env_key_name"),
    model: strField("model"),
    default_voice_id: strField("default_voice_id"),
    default_voice_name: strField("default_voice_name"),
    fallback_female_voice_id: strField("fallback_female_voice_id"),
    fallback_female_voice_name: strField("fallback_female_voice_name"),
    sample_rate_hz: numField("sample_rate_hz", true),
    mp3_bitrate_kbps: numField("mp3_bitrate_kbps", true),
    opus_codec: strField("opus_codec"),
    opus_bitrate_kbps: numField("opus_bitrate_kbps", true),
    opus_vbr: opusVbr,
    loudnorm_lufs: numField("loudnorm_lufs", false),
    tempo: numField("tempo", false),
    voice_tempos: voiceTempos,
    master_filter: masterFilter,
    sentence_gap_ms: numField("sentence_gap_ms", true),
    opening_statement_gap_ms: numField("opening_statement_gap_ms", true),
    paragraph_gap_ms: numField("paragraph_gap_ms", true),
    section_gap_ms: numField("section_gap_ms", true),
    page_lead_ms: numField("page_lead_ms", true),
    page_tail_ms: numField("page_tail_ms", true),
    silence_threshold_db: numField("silence_threshold_db", false),
    silence_pad_start_ms: numField("silence_pad_start_ms", true),
    silence_pad_end_ms: numField("silence_pad_end_ms", true),
    silence_fade_ms: numField("silence_fade_ms", true),
    lexicon,
    poll_wait_seconds: numField("poll_wait_seconds", true),
    max_poll_attempts: numField("max_poll_attempts", true),
    request_timeout_ms: numField("request_timeout_ms", true),
  };
  if (fallbacks.length > 0) faultFallback("global.json", `invalid voice_narration values for ${fallbacks.join(", ")}`);
  return out;
}

/** Resolve a dotted path (e.g. "meta.custom_data.product_id") against a parsed webhook body. */
export function getPath(obj: unknown, dotted: string | undefined): unknown {
  if (typeof dotted !== "string" || dotted === "") return undefined;
  let cur: unknown = obj;
  for (const part of dotted.split(".")) {
    if (cur === null || typeof cur !== "object") return undefined;
    if (part === "__proto__") return undefined;
    if (!Object.prototype.hasOwnProperty.call(cur, part)) return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}
