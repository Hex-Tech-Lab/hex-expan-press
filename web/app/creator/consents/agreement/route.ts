import { NextRequest, NextResponse } from "next/server";
import * as Sentry from "@sentry/nextjs";
import { SupabaseAdapter } from "../../../../../src/adapters/database/supabase.adapter";
import { getAgreementCopiesAdapter } from "../../../../../src/adapters/storage/agreement_copies.adapter";
import { readSignedAgreement } from "../../../../../src/use_cases/keep_signed_agreements";
import { strictChainHead } from "../../../../src/lib/consent-chain";
import { creatorContact } from "../../../../src/lib/creator-contact";
import { loadCreatorConsentRows } from "../../../../src/lib/creator-consents";
import { resolveCreatorProduct } from "../../../../src/lib/creator-product";
import { toError } from "../../../../src/lib/error-reporting";
import { getVerifiedPortalSession } from "../../../../src/lib/supabase-server";

export const runtime = "nodejs";
/** Two stores are read one after the other, each with its own time limit (storage_fetch_timeout_ms). */
export const maxDuration = 60;

const PRIVATE = { "cache-control": "private, no-store", "x-content-type-options": "nosniff" };
const say = (status: number, text: string) => new NextResponse(text, { status, headers: { ...PRIVATE, "content-type": "text/plain; charset=utf-8" } });

function unavailable(error: unknown, query: string): NextResponse {
  console.error(`[agreement-file] ${query} failed:`, toError(error).message);
  Sentry.captureException(toError(error), { tags: { surface: "agreement_file", query } });
  return say(503, `We couldn't open your signed agreement. Please try again in a few minutes, or write to ${creatorContact()} and we will send it to you.`);
}

/** GET /creator/consents/agreement?product=<id>: the creator's own signed agreement, from our own stores (ADR 0121). */
export async function GET(request: NextRequest): Promise<NextResponse> {
  const session = await getVerifiedPortalSession();
  if (!session) return NextResponse.redirect(new URL("/creator/signin", request.url), { status: 303, headers: PRIVATE });
  try {
    const { product, error: productError } = await resolveCreatorProduct<{ id: string; creator_id: string | null }>(session.supabase, "creator_id", request.nextUrl.searchParams.get("product"));
    if (productError) return unavailable(productError, "products");
    if (!product) return say(404, "We found no book with this address. Please open the agreement from your consents page.");
    // Read as the creator, so row level security decides. The same rule as on the pages names the signature that counts: a signature that
    // arrived late or was made in test mode can be newer and still retired. Without one that counts, the newest one the creator gave.
    const { rows, error: consentsError } = await loadCreatorConsentRows(session.supabase, product.creator_id, { kinds: ["C3_revenue_split"] });
    if (consentsError) return unavailable(consentsError, "consents");
    const head = strictChainHead(rows, product.id, "C3_revenue_split");
    const counts = head?.decision === "given" ? head : rows.find((row) => row.product_id === product.id && row.decision === "given");
    if (!counts) return say(404, "There is no signed agreement for this book yet.");
    const { data: signed, error } = await session.supabase.from("consents").select("evidence_path, document_sha256").eq("id", counts.id).single();
    if (error) return unavailable(error, "evidence_path");
    if (!signed.evidence_path) return unavailable(new Error(`the signed agreement of book ${product.id} names no file`), "evidence_path");
    const bytes = await readSignedAgreement({ path: signed.evidence_path, sha256: signed.document_sha256 }, new SupabaseAdapter(), getAgreementCopiesAdapter);
    if (!bytes) return unavailable(new Error(`no store gave the signed agreement of book ${product.id}`), "stores");
    // Sent as a stream: a function may answer with at most 4.5 MB at once, and a signed PDF may have 20 MB.
    return new NextResponse(new Blob([new Uint8Array(bytes)]).stream(), {
      headers: { ...PRIVATE, "content-type": "application/pdf", "content-disposition": 'attachment; filename="ExpanPress-signed-agreement.pdf"' },
    });
  } catch (err) {
    return unavailable(err, "agreement_file");
  }
}
