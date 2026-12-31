// record_agreement.ts: records the agreement PDF a creator is asked to sign for one book, and the share it names (ADR 0118).
//   1. Reads the PDF, already signed by ExpanPress, and takes its SHA-256.
//   2. Refuses when another contract for this book was signed or sent: two different contracts for one book must never be out at once.
//      Whether an old request is still open or was signed, only the e-sign provider knows. Look there, cancel it, then repeat with --replace.
//   3. Compares --share with the share the shop books (creator_terms) and says so when it differs or is missing.
//   4. With --apply, stores the PDF in the private bucket under its SHA-256, reads it back, and writes the row in product_agreements.
//      Then it looks once more for a contract that was sent in the meantime. After the row is written, the database stores no other one.
//
// The share is typed by a person from the PDF: nothing here reads it out of the text. The signed share is compared with creator_terms by
// the database (revenue_agreement_state) at every launch and every purchase.
// Dry run by default. --apply also needs --database <project ref>. Uses SUPABASE_URL and SUPABASE_SECRET_KEY; values are never printed.
//
// Exit codes: 0 = recorded, or the dry run passed; 1 = refused or failed; 2 = wrong arguments.
// Usage: node --env-file=.env --import tsx scripts/ops/record_agreement.ts <product id> <pdf file> --share <percent> --title <title>
//          [--replace] [--apply --database <project ref>]
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { getSupabaseAdmin } from "../../payments/src/supabase_admin.ts";
import { databaseRef } from "./launch_product.ts";
import { isDirectRun } from "./stuck_report.ts";

const USAGE = "usage: record_agreement.ts <product id> <pdf file> --share <percent> --title <title> [--replace] [--apply --database <project ref>]";
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const SHARE = /^\d{1,3}(?:\.\d{1,2})?$/;
const BUCKET = "legal-docs";
const KIND = "C3_revenue_split";

export interface RecordArgs {
  productId: string;
  file: string;
  share: number;
  title: string;
  replace: boolean;
  apply: boolean;
  database?: string;
}

/** Null when the arguments are not exactly the documented form. */
export function parseRecordArgs(argv: readonly string[]): RecordArgs | null {
  try {
    const { values, positionals } = parseArgs({
      args: [...argv],
      allowPositionals: true,
      options: { share: { type: "string" }, title: { type: "string" }, database: { type: "string" }, replace: { type: "boolean", default: false }, apply: { type: "boolean", default: false } },
    });
    const [productId, file, ...more] = positionals;
    const title = values.title?.trim();
    const share = SHARE.test(values.share ?? "") ? Number.parseFloat(values.share ?? "") : Number.NaN;
    if (!productId || !UUID.test(productId) || !file || more.length > 0 || !title || title.length > 120) return null;
    if (!(share > 0 && share <= 100) || values.apply !== (values.database !== undefined)) return null;
    return { productId, file, share, title, replace: values.replace, apply: values.apply, ...(values.database ? { database: values.database } : {}) };
  } catch (err) {
    // parseArgs throws on an unknown or incomplete option
    console.error(err instanceof Error ? err.message : String(err));
    return null;
  }
}

type Admin = NonNullable<Awaited<ReturnType<typeof getSupabaseAdmin>>>;
const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

/** The rows of a read, or a throw: an answer without rows and without an error is a fault too. */
function rowsOf<T>(what: string, { data, error }: { data: T[] | null; error: { message: string } | null }): T[] {
  if (error || !data) throw new Error(`${what} could not be read: ${error?.message ?? "neither rows nor an error"}`);
  return data;
}

/** The same for a whole list, asked with an exact count: one cut off at the server's limit, or without that count, is a fault. */
function allRowsOf<T>(what: string, answer: { data: T[] | null; error: { message: string } | null; count: number | null }): T[] {
  const rows = rowsOf(what, answer);
  if (answer.count !== rows.length) throw new Error(`${what} could not be read in full: ${rows.length} of ${answer.count ?? "an unknown number of"} rows`);
  return rows;
}

/** Throws when another contract for this book was signed or sent. Another share for the same PDF is another contract. */
async function assertNoOtherContract(sb: Admin, productId: string, sha: string, share: number): Promise<void> {
  const all = { count: "exact" } as const;
  const consents = allRowsOf("the consents", await sb.from("consents").select("external_ref, auth_provider, decision", all).eq("product_id", productId).eq("kind", KIND));
  const envelopes = allRowsOf("the envelopes", await sb.from("esign_envelopes").select("provider, envelope_id, document_sha256, creator_split_pct", all).eq("product_id", productId).eq("kind", KIND));
  const same = (e: (typeof envelopes)[number]): boolean => e.document_sha256 === sha && Number.parseFloat(String(e.creator_split_pct)) === share;
  // A signature without a recorded envelope counts as another contract too.
  if (consents.some((c) => c.decision === "given" && !envelopes.some((e) => same(e) && e.provider === c.auth_provider && e.envelope_id === c.external_ref))) {
    throw new Error("another contract for this book is already signed. If the creator is to sign this one, repeat with --replace: the book is not sold until it is signed");
  }
  const others = envelopes.filter((e) => !same(e));
  if (others.length > 0) {
    throw new Error(`another contract for this book was sent (${others.map((e) => e.envelope_id).join(", ")}). Look at the e-sign provider whether it was signed, cancel it if it is open, then repeat with --replace`);
  }
}

async function shareNote(sb: Admin, productId: string, share: number): Promise<string> {
  const [product] = rowsOf("the product", await sb.from("products").select("creator_id, title").eq("id", productId));
  if (!product) throw new Error("product not found");
  const now = new Date().toISOString();
  const [term] = rowsOf("the share in creator_terms", await sb
    .from("creator_terms").select("creator_split_pct").eq("creator_id", product.creator_id).eq("product_id", productId)
    .lte("effective_from", now).order("effective_from", { ascending: false }).limit(1));
  const book = `${product.title}: the creator gets ${share}%`;
  const later = allRowsOf("the later shares in creator_terms", await sb
    .from("creator_terms").select("creator_split_pct", { count: "exact" }).eq("creator_id", product.creator_id).eq("product_id", productId).gt("effective_from", now));
  if (later.some((t) => Number.parseFloat(String(t.creator_split_pct)) !== share)) return `${book}, but creator_terms has another share with a later date: with that difference no sale is possible`;
  if (!term) return `${book}. creator_terms has no share for this book yet: the book cannot be sold before it has one`;
  const booked = Number.parseFloat(String(term.creator_split_pct)); // the database gives a number or its text
  return booked === share ? `${book}, as in creator_terms` : `${book}, but creator_terms says ${booked}%: with that difference no sale is possible`;
}

/** Stored under its own SHA-256 and never replaced, then read back. */
async function store(sb: Admin, path: string, pdf: Uint8Array, sha: string): Promise<void> {
  const bucket = sb.storage.from(BUCKET);
  // A refusal can mean that this very file is there already. The read-back decides.
  const { error: uploadError } = await bucket.upload(path, pdf, { contentType: "application/pdf", upsert: false });
  const { data, error } = await bucket.download(path);
  if (error || !data) throw new Error(`the PDF is not in the storage: ${uploadError?.message ?? error?.message ?? "no file"}`);
  // Its size is compared first, so a larger file is never read.
  if (data.size !== pdf.length || sha256(await data.bytes()) !== sha) throw new Error("the PDF in the storage is not the one given here");
}

/** Runs every check, then records when asked. Returns the line to print. Throws when it is refused. */
export async function recordAgreement(args: RecordArgs): Promise<string> {
  const ref = databaseRef(process.env.SUPABASE_URL);
  if (!ref) throw new Error("SUPABASE_URL is not a Supabase project address");
  if (args.apply && args.database !== ref) throw new Error(`--database ${args.database} is not the configured database ${ref}`);
  const pdf = new Uint8Array(await readFile(args.file));
  if (Buffer.from(pdf.subarray(0, 5)).toString("latin1") !== "%PDF-") throw new Error("the file is not a PDF");
  const sb = await getSupabaseAdmin();
  if (!sb) throw new Error("SUPABASE_SECRET_KEY is not set");

  const sha = sha256(pdf);
  const note = await shareNote(sb, args.productId, args.share);
  if (!args.replace) await assertNoOtherContract(sb, args.productId, sha, args.share);
  const line = `"${args.title}", SHA-256 ${sha}. ${note}. Compare the share, the title and ExpanPress's signature with the PDF`;
  if (!args.apply) return `can be recorded on ${ref}: ${line}. Dry run: nothing was changed`;

  const object = `agreements/${sha}.pdf`;
  await store(sb, object, pdf, sha);
  const { error } = await sb.from("product_agreements").upsert(
    { product_id: args.productId, document_path: `${BUCKET}/${object}`, document_sha256: sha, document_title: args.title, creator_split_pct: args.share, updated_at: new Date().toISOString() },
    { onConflict: "product_id" },
  );
  if (error) throw new Error(`the database refused the row: ${error.message}`);
  if (!args.replace) {
    await assertNoOtherContract(sb, args.productId, sha, args.share).catch((err: unknown) => {
      throw new Error(`the agreement is recorded, but ${err instanceof Error ? err.message : String(err)}`, { cause: err });
    });
  }
  return `recorded on ${ref}: ${line}`;
}

/** Prints one line and returns the exit code. */
export async function runCli(argv: readonly string[]): Promise<0 | 1 | 2> {
  const args = parseRecordArgs(argv);
  if (!args) {
    console.error(USAGE);
    return 2;
  }
  try {
    console.log(await recordAgreement(args));
    return 0;
  } catch (err) {
    console.error(`stopped: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
}

if (isDirectRun(process.argv[1], import.meta.url)) process.exitCode = await runCli(process.argv.slice(2));
