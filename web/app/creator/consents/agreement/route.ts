import { NextRequest, NextResponse } from "next/server";
import * as Sentry from "@sentry/nextjs";
import { SupabaseAdapter } from "../../../../../src/adapters/database/supabase.adapter";
import { getAgreementCopiesAdapter } from "../../../../../src/adapters/storage/agreement_copies.adapter";
import { readSignedAgreement } from "../../../../../src/use_cases/keep_signed_agreements";
import { creatorContact } from "../../../../src/lib/creator-contact";
import { resolveCreatorProduct } from "../../../../src/lib/creator-product";
import { toError } from "../../../../src/lib/error-reporting";
import { getVerifiedPortalSession } from "../../../../src/lib/supabase-server";

export const runtime = "nodejs";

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
    const { product, error: productError } = await resolveCreatorProduct(session.supabase, "id", request.nextUrl.searchParams.get("product"));
    if (productError) return unavailable(productError, "products");
    if (!product) return say(404, "We found no book with this address. Please open the agreement from your consents page.");
    // Read as the creator, so row level security decides. The newest signature counts, also when it is not in force: it is what was signed.
    const { data, error } = await session.supabase
      .from("consents")
      .select("evidence_path, document_sha256")
      .eq("kind", "C3_revenue_split")
      .eq("decision", "given")
      .eq("product_id", product.id)
      .order("signed_at", { ascending: false })
      .order("id", { ascending: false })
      .limit(1);
    if (error || !data) return unavailable(error ?? new Error("neither rows nor an error"), "consents");
    const signed = data[0];
    if (!signed) return say(404, "There is no signed agreement for this book yet.");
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
