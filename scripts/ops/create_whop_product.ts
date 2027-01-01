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

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { STATUS_CODES } from "node:http";
import { WhopClient, WhopEnvironment, WhopError, type Whop } from "@whop/sdk";
import { z } from "zod";
import { DEFAULT_GLOBAL } from "../../payments/src/settings_registry.ts";
import { askAtTerminal, type Ask } from "./ask.ts";
import { isDirectRun } from "./stuck_report.ts";

const USAGE = "usage: create_whop_product.ts <file.json> <--live|--sandbox> [--apply --account <biz_...>]";

// The lengths are Whop's own limits (@whop/sdk, CreateProductsRequest and CreateVariantsRequest).
const Book = z.strictObject({
  product: z.strictObject({
    title: z.string().min(1).max(80),
    headline: z.string().min(1).max(80),
    description: z.string().min(1).max(1500),
    /** Decides the sales tax: https://docs.whop.com/api-reference/products/tax-categories. A product tax code counts only when the account remits its own tax. */
    tax_category: z.string().regex(/^[a-z][a-z_]+$/),
    /**
     * Our thank-you page, where Whop sends the buyer after paying. Whop takes it only when a product is created; later it is changed in the
     * dashboard. A try in the sandbox needs a copy of the file with the address of the test site.
     */
    thanks_url: z.url({ protocol: /^https$/ }),
  }),
  price: z.strictObject({
    title: z.string().min(1).max(30),
    currency: z.literal("usd"),
    amount: z.number().min(1).refine((n) => Math.round(n * 100) / 100 === n, "at most two decimals"),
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
export type Whops = Pick<WhopClient, "accounts" | "permissions" | "products" | "variants">;

/** What the key must be allowed to do. Without the two reads Whop leaves hidden items out of its lists, and each run would create one more. */
const NEEDED = ["access_pass:basic:read", "access_pass:create", "plan:basic:read", "plan:create"];
/** The SDK repeats a request that got no clear answer. A repeated create could make a second item, so it is sent once, and under one key for the same values. */
const once = (account: string, values: object) => ({
  maxRetries: 0,
  idempotencyKey: createHash("sha256").update(JSON.stringify([account, values])).digest("hex"),
});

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
  redirect_purchase_url: product.thanks_url,
});

/** Whop takes these and gives them back, but the types of @whop/sdk 2.8.1 do not know them yet. The terms of sale say that a purchase is not transferable. */
const untypedProductValues = ({ product }: Book) => ({ tax_category: product.tax_category, transferable: false });

const priceValues = ({ price }: Book) => ({
  title: price.title,
  billing_type: "one_time",
  currency: price.currency,
  initial_price: price.amount,
  allow_multiple_quantity: false,
  unlimited_stock: price.stock === null,
  ...(price.stock === null ? {} : { stock: price.stock }),
  release_method: "buy_now",
  visibility: "hidden",
});

/** Whop takes these and does not give them back with the product. Every other value must come back, or nothing is proven. */
const NOT_GIVEN_BACK = ["send_welcome_message", "redirect_purchase_url"];

/** Names every value that Whop holds differently from the reviewed file, or does not show. */
function differences(wanted: Record<string, unknown>, found: object): string[] {
  const held = found as Record<string, unknown>;
  return Object.entries(wanted).flatMap(([name, value]) => {
    if (NOT_GIVEN_BACK.includes(name)) return [];
    if (!(name in held)) return [`${name} is not shown`];
    return held[name] === value ? [] : [`${name} is ${JSON.stringify(held[name])}, not ${JSON.stringify(value)}`];
  });
}

function assertSame(what: string, wanted: Record<string, unknown>, found: object): void {
  const wrong = differences(wanted, found);
  if (wrong.length > 0) throw new Error(`${what} at Whop differs from the reviewed file: ${wrong.join("; ")}. Correct it in the Whop dashboard or archive it there, then run this again`);
}

/** The price with the title of the file, or null. Any other price could be bought too, so it is refused. */
async function onlyPrice(whop: Whops, account: string, product: string, title: string): Promise<{ id: string } | null> {
  const prices: Whop.VariantListItem[] = [];
  for await (const item of await whop.variants.list({ account_id: account, product_ids: [product] })) if (item.visibility !== "archived") prices.push(item);
  const [first, ...more] = prices;
  if (more.length > 0 || (first && first.title !== title)) {
    throw new Error(`the product ${product} has other prices than "${title}": ${prices.map((item) => `${item.id} "${item.title}"`).join(", ")}. Archive them, or anyone can buy at them`);
  }
  return first ?? null;
}

/** The one item with this title that is not archived, or null. Two of them need a person. */
async function only<T extends { id: string; title?: string | null; visibility?: string | null }>(items: AsyncIterable<T>, title: string): Promise<T | null> {
  const same: T[] = [];
  for await (const item of items) if (item.title === title && item.visibility !== "archived") same.push(item);
  if (same.length > 1) throw new Error(`Whop has ${same.length} items named "${title}": ${same.map((item) => item.id).join(", ")}. Archive all but one`);
  return same[0] ?? null;
}

/** A product as Whop holds it, checked against the reviewed file. */
async function checkedProduct(whop: Whops, id: string, book: Book): Promise<void> {
  assertSame(`the product ${id}`, { ...productValues(book), ...untypedProductValues(book) }, await whop.products.retrieve({ id }));
}

/** A price as Whop holds it, checked against the reviewed file. `earlier`: made by an earlier run, so copies can have been sold since. */
async function checkedPrice(whop: Whops, id: string, book: Book, earlier: boolean): Promise<Whop.Variant> {
  const price = await whop.variants.retrieve({ id });
  const { stock } = book.price;
  const sold = earlier && stock !== null && price.stock !== null && price.stock < stock;
  assertSame(`the price ${id}`, { ...priceValues(book), ...(sold ? { stock: price.stock } : {}) }, price);
  return price;
}

/**
 * Says where Whop sends the buyer after paying. Whop's API description has the address on the price (redirect_url); the types of @whop/sdk
 * 2.8.1 do not know it, and in the sandbox Whop took the product's address and showed none (1 January 2027). Another address is no reason
 * to stop, because the book still comes by email, but a person has to know.
 */
function afterPaying(price: object, wanted: string): string {
  const held = (price as { redirect_url?: unknown }).redirect_url;
  if (held === wanted) return `After paying, Whop sends the buyer to ${wanted}.`;
  if (typeof held === "string") return `CHECK: Whop shows ${held} as the page after paying, not ${wanted}. Set it in the Whop dashboard.`;
  return `Whop does not show the page after paying. Look at the first payment whether the buyer comes to ${wanted}.`;
}

/** Shows the plan, and creates what is missing when asked. Throws when it is refused. */
export async function createWhopProduct(whop: Whops, book: Book, args: WhopArgs, show: (line: string) => void): Promise<void> {
  const account = await whop.accounts.me();
  show(`${args.live ? "LIVE" : "Sandbox"} account ${account.id}, "${account.title}". Tax: remitted by ${account.tax_remitted_by ?? "nobody named"}, ${account.tax_type ?? "no type named"}.`);
  if (args.apply && args.account !== account.id) throw new Error(`the key belongs to ${account.id}, not to ${args.account}. Nothing was created`);

  const { data } = await whop.permissions.list({ resource_id: account.id, actions: NEEDED.join(",") });
  const missing = NEEDED.filter((action) => !data.some((item) => item.action === action && item.granted));
  if (missing.length > 0) throw new Error(`the key lacks ${missing.join(", ")}. Add them to the key in the Whop dashboard. Nothing was created`);

  const wantedProduct = productValues(book);
  const untyped = untypedProductValues(book);
  const wantedPrice = priceValues(book);
  const listed = await only(await whop.products.list({ account_id: account.id }), book.product.title);
  const knownPrice = listed && (await onlyPrice(whop, account.id, listed.id, book.price.title));
  if (!args.apply) {
    show(`Product: ${listed ? `already there, ${listed.id}` : "would be created"}\n${JSON.stringify({ ...wantedProduct, ...untyped }, null, 2)}`);
    show(`Price: ${knownPrice ? `already there, ${knownPrice.id}` : "would be created"}\n${JSON.stringify(wantedPrice, null, 2)}`);
    if (listed) await checkedProduct(whop, listed.id, book);
    if (knownPrice) show(afterPaying(await checkedPrice(whop, knownPrice.id, book, true), book.product.thanks_url));
    return show("Dry run: nothing was created.");
  }

  const productId = listed?.id ?? (await whop.products.create({ account_id: account.id, ...wantedProduct }, { ...once(account.id, { ...wantedProduct, ...untyped }), additionalBodyParameters: untyped })).id;
  // Shown at once, so that it is known even when the next step fails.
  show(`product_id=${productId}`);
  // Read back, because the answer to a create is not proof of what was saved. The price is made only for a product that is right.
  await checkedProduct(whop, productId, book);

  const priceId = knownPrice?.id ?? (await whop.variants.create({ account_id: account.id, product_id: productId, ...wantedPrice }, once(account.id, { productId, ...wantedPrice }))).id;
  show(`price_id=${priceId}`);
  const price = await checkedPrice(whop, priceId, book, knownPrice !== null);
  await onlyPrice(whop, account.id, productId, book.price.title);
  show(`purchase_url=${price.purchase_url}`);
  show(afterPaying(price, book.product.thanks_url));
  show("Whop does not give back the setting send_welcome_message. Check in the dashboard that no welcome message is sent.");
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
    const home = new URL(DEFAULT_GLOBAL.delivery.download_origin);
    const thanks = new URL(book.product.thanks_url);
    // The live product: exactly our address. The sandbox: no address of the live site, with www., pay. or a dot at the end either.
    const ofLiveSite = `.${thanks.hostname.replace(/\.$/, "")}`.endsWith(`.${home.hostname}`);
    if (args.live ? thanks.origin !== home.origin : ofLiveSite) {
      throw new Error(`thanks_url is ${book.product.thanks_url}, but ${args.live ? `the live product needs a page of ${home.origin}` : "a try in the sandbox needs the address of the test site, in a copy of the file"}`);
    }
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
