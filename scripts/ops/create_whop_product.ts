// create_whop_product.ts: creates one book's product and price at Whop, from a file that was reviewed first (scripts/ops/whop_products/).
// Both are hidden, so only a person with the address can open them. Sales are opened later, by launch_product.ts.
//
// Dry run by default: it shows the account and the values, and what is already there. --apply also needs --account <biz_...>, so nothing
// can be created in another account than the one meant.
// The live key is asked at a hidden prompt and is kept nowhere. The sandbox key is WHOP_SANDBOX_API_KEY from the environment.
// Safe to repeat: a product or price that is already there is checked and used, never created twice, and never changed.
//
// Exit codes: 0 = created, already there, or the dry run passed; 1 = refused or failed; 2 = wrong arguments.
// Usage: node --import tsx scripts/ops/create_whop_product.ts <file.json> <--live|--sandbox> [--apply --account <biz_...>]

import { readFileSync } from "node:fs";
import { STATUS_CODES } from "node:http";
import { WhopClient, WhopEnvironment, WhopError, type Whop } from "@whop/sdk";
import { z } from "zod";
import { askAtTerminal, type Ask } from "./ask.ts";
import { isDirectRun } from "./stuck_report.ts";

const USAGE = "usage: create_whop_product.ts <file.json> <--live|--sandbox> [--apply --account <biz_...>]";

// The lengths are Whop's own limits (@whop/sdk, CreateProductsRequest and CreateVariantsRequest).
const Book = z.strictObject({
  product: z.strictObject({
    title: z.string().min(1).max(80),
    headline: z.string().min(1).max(80),
    description: z.string().min(1).max(1500),
    tax_code: z.string().regex(/^[A-Z][A-Z_]+$/),
  }),
  price: z.strictObject({
    title: z.string().min(1).max(30),
    currency: z.string().regex(/^[a-z]{3}$/),
    amount: z.number().min(1),
    /** Copies that can be sold in all, or null for no limit. */
    stock: z.number().int().positive().nullable(),
  }),
});
export type Book = z.infer<typeof Book>;

export interface WhopArgs {
  file: string;
  live: boolean;
  apply: boolean;
  account?: string;
}

/** Null when the arguments are not exactly one of the documented forms. */
export function parseWhopArgs(argv: readonly string[]): WhopArgs | null {
  const [file, where, ...rest] = argv;
  if (!file?.endsWith(".json") || (where !== "--live" && where !== "--sandbox")) return null;
  const live = where === "--live";
  if (rest.length === 0) return { file, live, apply: false };
  const [apply, flag, account] = rest;
  if (rest.length !== 3 || apply !== "--apply" || flag !== "--account" || !/^biz_\w+$/.test(account ?? "")) return null;
  return { file, live, apply: true, account };
}

/** The parts of the Whop client that are used here. */
export type Whops = Pick<WhopClient, "accounts" | "products" | "variants">;

const productValues = ({ product }: Book) => ({
  title: product.title,
  headline: product.headline,
  description: product.description,
  visibility: "hidden",
  collect_shipping_address: false,
  global_affiliate_status: "disabled" as const,
  member_affiliate_status: "disabled" as const,
  // The buyer's email with the link comes from ExpanPress.
  send_welcome_message: false,
  product_tax_code_id: product.tax_code,
});

const priceValues = ({ price }: Book) => ({
  title: price.title,
  billing_type: "one_time",
  currency: price.currency,
  initial_price: price.amount,
  allow_multiple_quantity: false,
  unlimited_stock: price.stock === null,
  stock: price.stock,
  visibility: "hidden",
});

/** Names every value that Whop holds differently from the reviewed file. Whop leaves out settings that it does not give back. */
function differences(wanted: Record<string, unknown>, found: object): string[] {
  const held = found as Record<string, unknown>;
  return Object.entries(wanted).flatMap(([name, value]) => {
    if (!(name in held)) return [];
    // With no limit, Whop ignores the stock and can give back any number.
    if (name === "stock" && value === null) return [];
    return held[name] === value ? [] : [`${name} is ${JSON.stringify(held[name])}, not ${JSON.stringify(value)}`];
  });
}

function assertSame(what: string, wanted: Record<string, unknown>, found: object): void {
  const wrong = differences(wanted, found);
  if (wrong.length > 0) throw new Error(`${what} at Whop differs from the reviewed file: ${wrong.join("; ")}. Correct it in the Whop dashboard or archive it there, then run this again`);
}

/** The one item with this title, or null. Two of them need a person. */
async function only<T extends { id: string; title?: string | null }>(items: AsyncIterable<T>, title: string): Promise<T | null> {
  const same: T[] = [];
  for await (const item of items) if (item.title === title) same.push(item);
  if (same.length > 1) throw new Error(`Whop has ${same.length} items named "${title}": ${same.map((item) => item.id).join(", ")}. Archive all but one`);
  return same[0] ?? null;
}

/** A product as Whop holds it, checked against the reviewed file. Whop takes the tax code by its name and gives it back in words: "Books Digital Download". */
async function checkedProduct(whop: Whops, id: string, book: Book, show: (line: string) => void): Promise<void> {
  const wanted = productValues(book);
  const product: Whop.Product = await whop.products.retrieve({ id });
  assertSame(`the product ${id}`, wanted, product);
  const code = String(product.product_tax_code?.name ?? "none");
  if (code.toUpperCase().replaceAll(" ", "_") !== book.product.tax_code) throw new Error(`the product ${id} has the tax code "${code}", not ${book.product.tax_code}`);
  const unseen = Object.keys(wanted).filter((name) => name !== "product_tax_code_id" && !(name in product));
  if (unseen.length > 0) show(`Not given back by Whop, so check them in the dashboard: ${unseen.join(", ")}.`);
}

/** Shows the plan, and creates what is missing when asked. Throws when it is refused. */
export async function createWhopProduct(whop: Whops, book: Book, args: WhopArgs, show: (line: string) => void): Promise<void> {
  const account = await whop.accounts.me();
  show(`${args.live ? "LIVE" : "Sandbox"} account ${account.id}, "${account.title}". Tax: remitted by ${account.tax_remitted_by ?? "nobody named"}, ${account.tax_type ?? "no type named"}.`);
  if (args.apply && args.account !== account.id) throw new Error(`the key belongs to ${account.id}, not to ${args.account}. Nothing was created`);

  const wantedProduct = productValues(book);
  const wantedPrice = priceValues(book);
  const listed = await only(await whop.products.list({ account_id: account.id }), book.product.title);
  const knownPrice = listed && (await only(await whop.variants.list({ account_id: account.id, product_ids: [listed.id] }), book.price.title));
  if (!args.apply) {
    show(`Product: ${listed ? `already there, ${listed.id}` : "would be created"}\n${JSON.stringify(wantedProduct, null, 2)}`);
    show(`Price: ${knownPrice ? `already there, ${knownPrice.id}` : "would be created"}\n${JSON.stringify(wantedPrice, null, 2)}`);
    if (listed) await checkedProduct(whop, listed.id, book, show);
    if (knownPrice) assertSame(`the price ${knownPrice.id}`, wantedPrice, await whop.variants.retrieve({ id: knownPrice.id }));
    return show("Dry run: nothing was created.");
  }

  const productId = listed?.id ?? (await whop.products.create({ account_id: account.id, ...wantedProduct })).id;
  // Shown at once, so that it is known even when the next step fails.
  show(`product_id=${productId}`);
  // Read back, because the answer to a create is not proof of what was saved. The price is made only for a product that is right.
  await checkedProduct(whop, productId, book, show);

  const priceId = knownPrice?.id ?? (await whop.variants.create({ account_id: account.id, product_id: productId, ...wantedPrice })).id;
  show(`price_id=${priceId}`);
  const price = await whop.variants.retrieve({ id: priceId });
  assertSame(`the price ${priceId}`, wantedPrice, price);
  show(`purchase_url=${price.purchase_url}`);
  show(`Everything is there and was read back. The page is hidden, but anyone with that address can buy${book.price.stock === null ? "" : `, ${book.price.stock} in all`}.`);
}

/** Whop's own reason with the status number and its name. */
function faultText(err: unknown): string {
  if (err instanceof WhopError && err.statusCode !== undefined) return `${err.statusCode} ${STATUS_CODES[err.statusCode] ?? err.name}: ${err.message}`;
  return err instanceof Error ? err.message : String(err);
}

const connect = (live: boolean, token: string): Whops => new WhopClient({ token, environment: live ? WhopEnvironment.Production : WhopEnvironment.Sandbox });

/** Prints what happened and returns the exit code. */
export async function runCli(argv: readonly string[], ask: Ask = askAtTerminal, open: typeof connect = connect): Promise<0 | 1 | 2> {
  const args = parseWhopArgs(argv);
  if (!args) {
    console.error(USAGE);
    return 2;
  }
  try {
    const book = Book.parse(JSON.parse(readFileSync(args.file, "utf8")));
    const token = (args.live ? await ask("Paste the LIVE Whop API key (not shown): ", true) : (process.env.WHOP_SANDBOX_API_KEY ?? "")).trim();
    if (!token) throw new Error(args.live ? "no key was typed" : "WHOP_SANDBOX_API_KEY is not set");
    await createWhopProduct(open(args.live, token), book, args, (line) => console.log(line));
    return 0;
  } catch (err) {
    console.error(`create_whop_product: ${faultText(err)}`);
    return 1;
  }
}

if (isDirectRun(process.argv[1], import.meta.url)) process.exitCode = await runCli(process.argv.slice(2));
