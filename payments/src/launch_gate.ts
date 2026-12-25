/**
 * launch_gate.ts — pre-launch consent gate (extracted from the deleted
 * payments/bake_checkout.ts during the Sprint 15 heritage eradication).
 *
 * The static bake engine is gone (the checkout route + webhook resolve all
 * commercial state from Supabase now), but this gate remains the operator's
 * pre-launch control: it verifies IN SUPABASE that every mandatory consent
 * kind is actively given and — F6 — that the C2 head approved the product's
 * CURRENT release PDF (document_sha256 === products.release_sha256).
 *
 * Sprint 17: chain resolution is the SAME creator-wide strict resolver the
 * checkout route uses (strictActiveConsentKinds / strictChainHead), and the
 * database enforces the identical rule on the 'live' transition via the
 * products_launch_gate trigger. Run this before launching to get a readable
 * verdict; the trigger is the authority.
 */

import { normalizeSha256, strictActiveConsentKinds, strictChainHead, type ConsentChainRow } from "../../web/src/lib/consent-chain.ts";
import { GLOBAL, saleContactsCaptureOn } from "./settings_registry.ts";
import { splitMatchesOwner } from "./terms.ts";
import { isHouse } from "../../web/src/lib/house.ts";

export type ConsentKind = "C1_data_accuracy" | "C2_release_approval" | "C3_revenue_split";
const CONSENT_KINDS: ConsentKind[] = ["C1_data_accuracy", "C2_release_approval", "C3_revenue_split"];

export interface ConsentRow extends ConsentChainRow {
  signed_at: string | null;
  document_sha256?: string | null;
}

// Hermetic in tests: pass a fetchImpl; env is read lazily at call time, never
// at import time.
export const assertLaunchConsents = async (
  dbProductId: string,
  fetchImpl?: typeof fetch,
): Promise<void> => {
  const blocked = (why: string): never => {
    throw new Error(`launch blocked: ${dbProductId}: ${why}`);
  };
  const base = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SECRET_KEY;
  if (!base || !key) {
    return blocked("missing consent(s): SUPABASE_URL/SUPABASE_SECRET_KEY not configured");
  }
  const doFetch = fetchImpl ?? fetch;
  // Launch refusal: SQL launch_block_reason cannot read the settings registry, so this lives in the TS pre-launch gate.
  if (!saleContactsCaptureOn()) {
    blocked("buyer contact capture is off (payments.sale_contacts_capture_enabled is false)");
  }
  // Probe without selecting any email address so a missing or unreadable table blocks launch clearly.
  let probeRes: Response;
  try {
    probeRes = await doFetch(`${base}/rest/v1/sale_contacts?select=sale_id&limit=1`, {
      headers: { apikey: key, Authorization: `Bearer ${key}` },
    });
  } catch (e) {
    return blocked(`sale_contacts table is unreadable: ${(e as Error).message}`);
  }
  if (!probeRes.ok) {
    let rawErr = "";
    try {
      rawErr = await probeRes.text();
    } catch (err) {
      console.error("[launch_gate] failed to read sale_contacts error body:", err instanceof Error ? err.name : "unknown");
      rawErr = "";
    }
    const missing = probeRes.status === 404 || rawErr.includes("PGRST205") || rawErr.includes("42P01");
    if (missing) blocked(`sale_contacts table is missing (HTTP ${probeRes.status})`);
    blocked(`sale_contacts table is unreadable (HTTP ${probeRes.status})`);
  }
  try {
    const probeBody = await probeRes.json();
    if (!Array.isArray(probeBody)) blocked("sale_contacts table is unreadable: unexpected response shape");
  } catch (e) {
    if (e instanceof Error && e.message.startsWith(`launch blocked: ${dbProductId}: `)) throw e;
    blocked(`sale_contacts table is unreadable: ${(e as Error).message}`);
  }
  const getJson = async <T>(url: string, label: string, requireComplete = false): Promise<T> => {
    let res: Response;
    try {
      res = await doFetch(url, {
        headers: { apikey: key!, Authorization: `Bearer ${key}`, ...(requireComplete ? { Prefer: "count=exact" } : {}) },
      });
    } catch (e) {
      return blocked(`${label} lookup failed: ${(e as Error).message}`);
    }
    if (!res.ok) blocked(`${label} lookup HTTP ${res.status}`);
    let body: T;
    try {
      body = (await res.json()) as T;
    } catch (e) {
      return blocked(`${label} lookup returned unparseable body: ${(e as Error).message}`);
    }
    if (requireComplete) {
      // Supersession needs the COMPLETE chain: a response truncated by the
      // PostgREST row cap could omit a superseding row. Fail closed.
      const total = Number(res.headers.get("content-range")?.split("/")[1]);
      const got = Array.isArray(body) ? body.length : -1;
      if (!Number.isInteger(total) || total !== got) blocked(`${label} history incomplete (got ${got} of ${Number.isNaN(total) ? "unknown" : total})`);
    }
    return body;
  };

  // Product first: its owner scopes the creator-wide consent chain.
  const productRows = await getJson<Array<{ creator_id?: string | null; release_sha256?: string | null }>>(
    `${base}/rest/v1/products?id=eq.${encodeURIComponent(dbProductId)}&select=creator_id,release_sha256`,
    "release",
  );
  const productRow = productRows?.[0];
  const releaseSha = normalizeSha256(productRow?.release_sha256);
  if (!releaseSha) {
    const raw = productRow?.release_sha256;
    blocked(`product has no valid release_sha256 (got ${raw === undefined || raw === null ? "none" : JSON.stringify(raw)})`);
  }
  const ownerId = productRow?.creator_id;
  if (!ownerId) blocked("product has no owner");

  // Checks the creator_terms row in force now (ADR 0100 (private register)); unlike SQL launch_block_reason, also requires it to predate now by creator_terms_lead_minutes.
  const assertCreatorTerms = async (isHouse: boolean): Promise<void> => {
    const leadMinutes = GLOBAL.payments.creator_terms_lead_minutes;
    if (!Number.isInteger(leadMinutes) || leadMinutes <= 0) {
      blocked("invalid payments.creator_terms_lead_minutes in settings registry");
    }
    const nowMs = Date.now();
    const asOf = new Date(nowMs).toISOString();
    const termsRows = await getJson<Array<{ creator_split_pct?: string | number | null; effective_from?: string | null }>>(
      `${base}/rest/v1/creator_terms?creator_id=eq.${encodeURIComponent(ownerId!)}` +
        `&product_id=eq.${encodeURIComponent(dbProductId)}` +
        `&effective_from=lte.${encodeURIComponent(asOf)}` +
        `&select=creator_split_pct,effective_from` +
        `&order=effective_from.desc` +
        `&limit=1`,
      "creator terms",
    );
    const currentTerms = Array.isArray(termsRows) ? termsRows?.[0] : undefined;
    if (!currentTerms) return blocked("creator terms missing");
    // Require a numeric value before Number() so blank strings, null, or booleans fail closed.
    const rawPct = currentTerms.creator_split_pct;
    const pct =
      typeof rawPct === "number" || (typeof rawPct === "string" && rawPct.trim() !== "")
        ? Number(rawPct)
        : Number.NaN;
    if (!Number.isFinite(pct) || pct < 0 || pct > 100) {
      blocked("creator terms invalid");
    }
    if (!splitMatchesOwner(pct, isHouse)) blocked("creator terms do not match the owner type");
    const rawEffectiveFrom = currentTerms.effective_from;
    const effectiveFromMs =
      typeof rawEffectiveFrom === "string" && rawEffectiveFrom.trim() !== ""
        ? Date.parse(rawEffectiveFrom)
        : Number.NaN;
    if (!Number.isFinite(effectiveFromMs)) {
      blocked("creator terms invalid");
    }
    if (effectiveFromMs > nowMs - leadMinutes * 60_000) {
      blocked("creator terms started too recently");
    }
  };

  // House title (founder decision, 2026-11-19): no creator consents C1-C3 and no C2 approval. The release file must still
  // match the digest the operator pinned in house_release_pins. Mirrors launch_block_reason (migration 20261223200000).
  const creatorRows = await getJson<Array<{ is_house?: boolean | null }>>(
    `${base}/rest/v1/creators?id=eq.${encodeURIComponent(ownerId!)}&select=is_house`,
    "creator",
  );
  if (isHouse(creatorRows?.[0]?.is_house)) {
    const pinRows = await getJson<Array<{ sha256?: string | null }>>(
      `${base}/rest/v1/house_release_pins?product_id=eq.${encodeURIComponent(dbProductId)}&select=sha256`,
      "house pin",
    );
    const pinnedSha = normalizeSha256(pinRows?.[0]?.sha256);
    if (pinnedSha !== releaseSha) {
      blocked(`house release hash does not match the pinned release file (pinned ${pinnedSha ?? "none"}, current ${releaseSha})`);
    }
    await assertCreatorTerms(true);
    return;
  }

  const rows = await getJson<ConsentRow[]>(
    `${base}/rest/v1/consents?creator_id=eq.${encodeURIComponent(ownerId!)}` +
      `&select=id,kind,decision,product_id,signed_at,supersedes,supersedes_ids,document_sha256` +
      `&order=signed_at.desc,id.desc`,
    "consent",
    true,
  );
  for (const r of rows) {
    if (r.signed_at === null || r.signed_at === undefined) blocked(`consent ${r.id ?? r.kind} has null signed_at`);
  }

  const active = strictActiveConsentKinds(rows, dbProductId);
  const missing = CONSENT_KINDS.filter((k) => !active.has(k));
  if (missing.length > 0) blocked(`missing consent(s): ${missing.join(", ")}`);

  // F6: the C2 head must have approved the product's CURRENT release PDF.
  const c2Head = strictChainHead(rows, dbProductId, "C2_release_approval")!;
  const approvedSha = normalizeSha256(c2Head.document_sha256);
  if (!approvedSha) blocked(`C2 approval ${c2Head.id} has no valid document_sha256`);
  if (approvedSha !== releaseSha) {
    blocked(`C2 approved a different release (approved ${approvedSha}, current ${releaseSha})`);
  }
  // Migration 20261224210000: C3 must rest on a live envelope. The rule lives in SQL; anything but "accepted" blocks.
  const agreement = await getJson<unknown>(
    `${base}/rest/v1/rpc/revenue_agreement_state?p_creator_id=${encodeURIComponent(ownerId!)}&p_product_id=${encodeURIComponent(dbProductId)}`,
    "revenue agreement",
  );
  if (agreement !== "accepted") {
    blocked(typeof agreement === "string" && agreement ? agreement : "revenue agreement (C3) could not be checked");
  }
  await assertCreatorTerms(false);
};
