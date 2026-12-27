// delete_buyer_data.ts: deletes one buyer's data when that buyer asks for it (ADR 0092 decision 2).
// Starts from one sale id out of the buyer's message and finds every sale made with the same address. The database function
// public.delete_buyer_data decides what is free, held or refused, and deletes the free sales in one transaction.
//
// The address is asked at a hidden prompt and only its hash leaves this file, so it is in no shell history, log or audit line.
// Dry run by default. --apply also needs --database <project ref>, so nothing can be deleted in another database than the one meant.
// It sends no email. It prints a draft answer, which a person checks and sends.
// Safe to repeat. A deletion cannot be undone.
// Uses SUPABASE_URL, SUPABASE_SECRET_KEY and EXPAN_SETTINGS_GLOBAL from the environment. Values are never printed.
//
// Exit codes: 0 = done, already done, or the dry run passed; 1 = refused or failed; 2 = wrong arguments.
// Usage: node --env-file=.env --import tsx scripts/ops/delete_buyer_data.ts <provider> <sale id> [--apply --database <project ref>]

import { userInfo } from "node:os";
import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";
import { z } from "zod";
import { dbFault } from "../../payments/src/db_fault.ts";
import { hashEmail } from "../../payments/src/provider.ts";
import { GLOBAL, paymentProviderDisplayName, sellerIsUs } from "../../payments/src/settings_registry.ts";
import { getSupabaseAdmin } from "../../payments/src/supabase_admin.ts";
import { databaseRef } from "./launch_product.ts";
import { parseRefundArgs as parseSaleArgs, type RefundArgs as SaleArgs } from "./record_refund.ts";
import { isDirectRun } from "./stuck_report.ts";

const USAGE = "usage: delete_buyer_data.ts <provider> <sale id> [--apply --database <project ref>]";

const Sale = z.object({
  provider: z.string(),
  sale_id: z.string(),
  sold_at: z.string(),
  state: z.enum(["free", "held", "owed", "shared"]),
  held_until: z.string().nullable(),
});
const Answer = z.discriminatedUnion("status", [
  z.object({ status: z.enum(["no_sale", "other_address", "already_deleted"]) }),
  z.object({ status: z.literal("found"), sales: z.array(Sale), marketing_opt_in: z.boolean() }),
]);
type BuyerSale = z.infer<typeof Sale>;
type Found = Extract<z.infer<typeof Answer>, { status: "found" }>;

/** Asks one question. `hidden`: what is typed is not shown. */
export type Ask = (question: string, hidden?: boolean) => Promise<string>;

const day = (iso: string): string => new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "Africa/Cairo" });

const describe = (sale: BuyerSale): string => {
  const name = `${sale.provider} sale ${sale.sale_id} of ${day(sale.sold_at)}`;
  switch (sale.state) {
    case "free":
      return `${name}: can be deleted`;
    case "held":
      return `${name}: kept until ${day(sale.held_until ?? "")}, because money went back or was in question`;
    case "owed":
      return `${name}: refused, the buyer has not received the book. Deliver it first, or refund the sale in full; a refund keeps the address for ${GLOBAL.retention.buyer_contact_days} more days, so tell the buyer that date first`;
    case "shared":
      return `${name}: refused, another provider has a sale with the same id, so its links cannot be told apart`;
  }
};

/** The draft answer to the buyer. Only what is true for these sales is said. */
export function draftAnswer(sales: readonly BuyerSale[]): string {
  const deleted = sales.filter((sale) => sale.state === "free");
  const lines: string[] = [];
  if (deleted.length > 0) {
    lines.push(
      `I have deleted your email address, and the codes that led from it to your purchase, for: ${deleted.map((sale) => sale.sale_id).join(", ")}.`,
      "The download link for these purchases no longer works.",
      "I keep the record of the sale itself (date, book and amount) without your address, because tax rules ask for it.",
      "Backups of my database can still hold the deleted data until they expire.",
    );
  }
  for (const sale of sales) {
    if (sale.state === "held") lines.push(`For ${sale.sale_id} I keep your address until ${day(sale.held_until ?? "")}, because of a refund or a question about the payment. It is deleted after that date.`);
    if (sale.state === "shared") lines.push(`I could not delete the data of ${sale.sale_id} yet. I will write to you again about it.`);
    if (sale.state === "owed") lines.push(`For ${sale.sale_id} you have not received your book yet. Please tell me whether you want the book or your money back.`);
  }
  for (const provider of new Set(sales.map((sale) => sale.provider))) {
    const name = paymentProviderDisplayName(provider);
    lines.push(sellerIsUs(provider) ? `${name} processed your payment and keeps its own records. Please ask ${name} about those.` : `${name} is the seller of your purchase and keeps its own records. Please ask ${name} about those.`);
  }
  lines.push("I keep your request and this answer only as proof that it was done.");
  return lines.join("\n");
}

/** Checks the request, shows the plan, and deletes when asked. Returns the lines to print. Throws when it is refused. */
export async function deleteBuyerData(args: SaleArgs, ask: Ask, show: (line: string) => void): Promise<void> {
  const ref = databaseRef(process.env.SUPABASE_URL);
  if (!ref) throw new Error("SUPABASE_URL is not a Supabase project address");
  if (args.apply && args.database !== ref) throw new Error(`--database ${args.database} is not the configured database ${ref}`);
  const sb = await getSupabaseAdmin();
  if (!sb) throw new Error("SUPABASE_SECRET_KEY is not set");

  // Another person can know both the sale id and the address, so knowing them proves nothing.
  show("The request must come from the buyer's own address, or the buyer must have said yes to an email sent there. That email says that the download link ends.");
  if ((await ask("Is that so? Type yes: ")).trim().toLowerCase() !== "yes") throw new Error("the request is not confirmed. Nothing was changed");
  const typed = (await ask("The buyer's email address (not shown): ", true)).trim();
  if (!z.email().safeParse(typed).success) throw new Error("that is not an email address. Nothing was changed");

  const call = async (apply: boolean): Promise<Found | null> => {
    const { data, error } = await sb
      .rpc("delete_buyer_data", {
        p_provider: args.provider,
        p_sale_id: args.saleId,
        p_email_hash: hashEmail(typed),
        p_retention_days: GLOBAL.retention.buyer_contact_days,
        p_by: userInfo().username,
        p_apply: apply,
      })
      .abortSignal(AbortSignal.timeout(GLOBAL.payments.sync_http_timeout_ms));
    if (error) throw new Error(`${apply ? "the deletion did not finish, so it may be done or not. Run it again without --apply to see" : "the sales could not be read"}: ${dbFault(error)}`);
    const answer = Answer.parse(data);
    if (answer.status === "no_sale") throw new Error(`no ${args.provider} sale ${args.saleId} in ${ref}`);
    if (answer.status === "other_address") throw new Error(`${args.provider} sale ${args.saleId} was not made with that address. Nothing was changed`);
    return answer.status === "found" ? answer : null;
  };

  const plan = await call(false);
  if (!plan) return show(`the buyer data of ${args.provider} sale ${args.saleId} is already deleted in ${ref}.`);
  for (const sale of plan.sales) show(describe(sale));
  if (plan.marketing_opt_in) show("This address is also signed up for marketing email. This tool does not change that: ask the buyer, and record an opt-out if they want it.");
  const free = plan.sales.filter((sale) => sale.state === "free").length;
  if (!args.apply) return show(`Dry run in ${ref}: nothing was changed. ${free} of ${plan.sales.length} sales can be deleted.`);
  if (free === 0) throw new Error("no sale can be deleted now. Nothing was changed");
  if ((await ask(`Delete the buyer data of ${free} sales in ${ref}? This cannot be undone. Type delete: `)).trim() !== "delete") throw new Error("not confirmed. Nothing was changed");

  const done = await call(true);
  // Null: another run deleted the named sale between the plan and this call.
  if (!done) return show(`the buyer data of ${args.provider} sale ${args.saleId} was deleted by another run in ${ref}.`);
  show(`Deleted in ${ref}: ${done.sales.filter((sale) => sale.state === "free").length} of ${done.sales.length} sales. A marked copy is deleted by the next daily run.`);
  show(`\nDraft answer to the buyer, not sent:\n\n${draftAnswer(done.sales)}`);
}

/** Asks at the terminal. A hidden answer is read without showing it. */
async function askAtTerminal(question: string, hidden = false): Promise<string> {
  if (!process.stdin.isTTY) throw new Error("this tool asks questions, so it needs a terminal");
  process.stdout.write(question);
  const output = new Writable({ write: (chunk: Buffer, _encoding, done) => (hidden ? done() : void process.stdout.write(chunk, () => done())) });
  const terminal = createInterface({ input: process.stdin, output, terminal: true });
  try {
    return await terminal.question("");
  } finally {
    terminal.close();
    if (hidden) process.stdout.write("\n");
  }
}

/** Prints what happened and returns the exit code. */
export async function runCli(argv: readonly string[], ask: Ask = askAtTerminal): Promise<0 | 1 | 2> {
  const args = parseSaleArgs(argv);
  if (!args) {
    console.error(USAGE);
    return 2;
  }
  try {
    await deleteBuyerData(args, ask, (line) => console.log(line));
    return 0;
  } catch (err) {
    console.error(`delete_buyer_data: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
}

if (isDirectRun(process.argv[1], import.meta.url)) process.exitCode = await runCli(process.argv.slice(2));
