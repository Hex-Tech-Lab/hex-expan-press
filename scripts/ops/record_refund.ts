// record_refund.ts: books the refund of a sale that was refunded in full at Whop.
// A Whop refund notice ends the buyer's link and leaves the mark SALE_REFUNDED in audit_log, but writes no refund row in orders, so the
// sale would still count as income. This adds that row: the full reversal of the sale, dated when the refund was marked.
// Without the mark nothing is booked: the mark is the only proof here that the whole amount went back (ADR 0103).
//
// Dry run by default. --apply also needs --database <project ref>, so a refund cannot be booked in another database than the one meant.
// Safe to repeat: a refund that is already booked is not booked again.
// Uses SUPABASE_URL, SUPABASE_SECRET_KEY and EXPAN_SETTINGS_GLOBAL from the environment. Values are never printed.
//
// Exit codes: 0 = booked, already booked, or the dry run passed; 1 = refused or failed; 2 = wrong arguments.
// Usage: node --env-file=.env --import tsx scripts/ops/record_refund.ts <provider> <sale id> [--apply --database <project ref>]

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { appendRefund, findRefundAsync, findSaleAsync, type SaleRecord } from "../../payments/src/ledger.ts";
import { refundedInFullAt } from "../../payments/src/refund_mark.ts";
import { DEFAULT_PAYMENT_PROVIDERS, GLOBAL } from "../../payments/src/settings_registry.ts";
import { getSupabaseAdmin } from "../../payments/src/supabase_admin.ts";
import { databaseRef } from "./launch_product.ts";
import { isDirectRun } from "./stuck_report.ts";

const USAGE = "usage: record_refund.ts <provider> <sale id> [--apply --database <project ref>]";
const PROJECT_REF = /^[a-z0-9]+$/;
const SALE_ID = /^[A-Za-z0-9][\w-]*$/;

export interface RefundArgs {
  provider: string;
  saleId: string;
  apply: boolean;
  database?: string;
}

/** Null when the arguments are not exactly one of the two documented forms. */
export function parseRefundArgs(argv: readonly string[]): RefundArgs | null {
  const [provider, saleId, ...rest] = argv;
  if (!provider || !Object.hasOwn(DEFAULT_PAYMENT_PROVIDERS, provider) || !saleId || !SALE_ID.test(saleId)) return null;
  if (rest.length === 0) return { provider, saleId, apply: false };
  const [apply, flag, database] = rest;
  if (rest.length !== 3 || apply !== "--apply" || flag !== "--database" || !database || !PROJECT_REF.test(database)) return null;
  return { provider, saleId, apply: true, database };
}

const describeSale = (sale: SaleRecord): string => `${sale.provider} sale ${sale.sale_id} of ${sale.amount_usd.toFixed(2)} ${sale.currency.toUpperCase()}`;

/** The lowest fence: a refund booked by a notice between the check and the write keeps its own data. */
const LOWEST_FENCE = 0;

/** Checks the sale and its mark, then books the refund when asked. Returns the line to print. Throws when it is refused. */
export async function recordRefund(args: RefundArgs): Promise<string> {
  const ref = databaseRef(process.env.SUPABASE_URL);
  if (!ref) throw new Error("SUPABASE_URL is not a Supabase project address");
  if (args.apply && args.database !== ref) throw new Error(`--database ${args.database} is not the configured database ${ref}`);
  const sb = await getSupabaseAdmin();
  if (!sb) throw new Error("SUPABASE_SECRET_KEY is not set");

  // The ledger reads its local file before the database. The file on this computer can hold the sales of another database, so every
  // lookup here gets a file that does not exist, in a folder that only this user can open.
  const folder = mkdtempSync(path.join(tmpdir(), "record-refund-"));
  const noFile = path.join(folder, "sales.jsonl");
  const { provider, saleId } = args;
  const booked = () => findRefundAsync(provider, saleId, noFile);
  try {
    const sale = await findSaleAsync(provider, saleId, noFile);
    if (!sale) throw new Error(`no ${provider} sale ${saleId} in ${ref}`);
    const earlier = await booked();
    if (earlier) return `the refund of ${describeSale(earlier)} is already booked in ${ref}, dated ${earlier.ts}.`;
    const at = await refundedInFullAt(sb, provider, saleId, AbortSignal.timeout(GLOBAL.payments.sync_http_timeout_ms));
    if (!at) throw new Error(`${describeSale(sale)} has no mark SALE_REFUNDED in ${ref}: a full refund is not proven`);
    if (!args.apply) return `the refund of ${describeSale(sale)}, marked ${at}, can be booked in ${ref}. Dry run: nothing was changed.`;
    try {
      await appendRefund({ provider, sale_id: saleId, ts: at }, noFile, LOWEST_FENCE);
    } catch (err) {
      // The database can have saved the row although its answer was lost.
      throw new Error(`the write did not finish, so the refund may be booked or not: ${err instanceof Error ? err.message : String(err)}. Run it again without --apply to see`, { cause: err });
    }
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
  // Read back from the database, because the local file is gone.
  const row = await booked();
  if (!row) throw new Error("the refund row is not in the database after the write. Run it again");
  return `the refund of ${describeSale(row)} is booked in ${ref}.`;
}

/** Prints one line and returns the exit code. */
export async function runCli(argv: readonly string[]): Promise<0 | 1 | 2> {
  const args = parseRefundArgs(argv);
  if (!args) {
    console.error(USAGE);
    return 2;
  }
  try {
    console.log(await recordRefund(args));
    return 0;
  } catch (err) {
    console.error(`record_refund: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
}

if (isDirectRun(process.argv[1], import.meta.url)) process.exitCode = await runCli(process.argv.slice(2));
