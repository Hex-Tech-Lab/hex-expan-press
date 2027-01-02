// launch_product.ts: the only supported way to put a book on live sale.
//   1. Runs assertLaunchConsents: consents, the approved release file, creator terms, and buyer contact capture.
//      Then what is sold: real sales are booked (as set here; the running site has its own value), a store id, a price, a currency we
//      book in, and an active payment rail. Whop is asked whether its payment link sells this product at this price, and a difference
//      refuses the launch. Price and rail are printed, and a person compares them with the provider where Whop could not be asked.
//   2. Refuses an address that does not hold the file's SHA-256 (payments/src/release_key.ts): behind it the file could be replaced after the launch.
//   3. Downloads both files a buyer can get, the R2 copy and the Supabase file served when R2 cannot, and checks that each has the
//      approved SHA-256.
//   4. When each buyer gets a marked copy (watermark.enabled) and the release is a PDF, makes a trial copy: a book that cannot be marked must be found before it is sold.
//      Before that setting is turned on, run this for every live book with it on: a live book gets the same checks.
//      Without a trial copy (the setting is off, wrong or missing here, or the release is not a PDF) --apply also needs --without-mark,
//      so that a book is never sold unmarked by mistake.
//   5. With --apply, sets checkout_mode to live for the exact release that was checked. The products_launch_gate trigger checks
//      the consents, the release and the terms again in the database.
//
// Dry run by default. --apply also needs --database <project ref>, so a launch cannot reach another database than the one meant.
// Uses SUPABASE_URL, SUPABASE_SECRET_KEY, the R2_* names, PAYMENTS_LIVE_BOOKING_ENABLED and EXPAN_SETTINGS_GLOBAL from the environment, and
// for the question to Whop EXPAN_SETTINGS_PROVIDERS and the key it names. Values are never printed.
// The settings registry reads the environment when it is imported, so Node loads the file (--env-file), never this script.
// A value already set in the shell wins over the file.
//
// Exit codes: 0 = launched, already live, or the dry run passed; 1 = refused or failed; 2 = wrong arguments.
// Usage: node --env-file=.env --import tsx scripts/ops/launch_product.ts <product id> [--apply --database <project ref> [--without-mark]]

import { createHash, randomBytes } from "node:crypto";
import { compareWhopOffer } from "../../src/adapters/payments/whop_offer.ts";
import { getR2StorageAdapter, SupabaseStorageAdapter, type SupabaseStorageAdmin } from "../../src/adapters/storage/r2.adapter.ts";
import { markForBuyer, readMarks, sha256Hex } from "../../payments/src/buyer_mark.ts";
import { assertLaunchConsents } from "../../payments/src/launch_gate.ts";
import { readAtMost } from "../../payments/src/release_bytes.ts";
import { isPdfRelease, releaseKeyFingerprint } from "../../payments/src/release_key.ts";
import { bookingAllowed, GLOBAL, isAllowedCurrency, isEnabledPaymentProvider } from "../../payments/src/settings_registry.ts";
import { getSupabaseAdmin } from "../../payments/src/supabase_admin.ts";
import { verifiedProviderNames } from "../../web/app/api/billing/webhook/verifiers.ts";
import { resolveCheckoutRails } from "../../web/src/lib/checkout-rails.ts";
import { railUrlProblem } from "../../web/src/lib/checkout-url.ts";
import { productPriceUsd } from "../../web/src/lib/product-purchasable.ts";
import { isDirectRun } from "./stuck_report.ts";

const USAGE = "usage: launch_product.ts <product id> [--apply --database <project ref> [--without-mark]]";
const PROJECT_REF = /^[a-z0-9]+$/;
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export interface LaunchArgs {
  productId: string;
  apply: boolean;
  database?: string;
  /** The person who launches knows that buyers get copies without a mark. */
  withoutMark?: boolean;
}

/** Null when the arguments are not exactly one of the documented forms. */
export function parseLaunchArgs(argv: readonly string[]): LaunchArgs | null {
  const [productId, ...rest] = argv;
  if (!productId || !UUID.test(productId)) return null;
  if (rest.length === 0) return { productId, apply: false };
  const [apply, flag, database, unmarked, ...more] = rest;
  if (more.length > 0 || (unmarked !== undefined && unmarked !== "--without-mark")) return null;
  if (apply !== "--apply" || flag !== "--database" || !database || !PROJECT_REF.test(database)) return null;
  return { productId, apply: true, database, ...(unmarked ? { withoutMark: true } : {}) };
}

/** The project ref in SUPABASE_URL, or null unless it is a plain https Supabase origin: the secret key is sent to this address. */
export function databaseRef(url: string | undefined): string | null {
  if (!url || !URL.canParse(url)) return null;
  const { protocol, host, origin, href } = new URL(url);
  if (protocol !== "https:" || href !== `${origin}/`) return null;
  return /^([a-z0-9]+)\.supabase\.co$/.exec(host)?.[1] ?? null;
}

type Admin = NonNullable<Awaited<ReturnType<typeof getSupabaseAdmin>>>;
interface Product {
  creator_id: string;
  release_path: string | null;
  release_sha256: string | null;
  checkout_mode: string | null;
  store_product_id: string | null;
  price_usd: number | string | null;
  currency: string | null;
}

async function readProduct(sb: Admin, id: string): Promise<Product> {
  const { data, error } = await sb.from("products").select("creator_id, release_path, release_sha256, checkout_mode, store_product_id, price_usd, currency").eq("id", id).maybeSingle();
  if (error) throw new Error(`product lookup failed: ${error.message}`);
  if (!data) throw new Error("product not found");
  return data as Product;
}

/**
 * What the buyer pays, and where. A sale in another currency than the product's is refused after the buyer has paid, so the currency is
 * checked here. The returned text is shown to the person who launches.
 */
async function assertSellable(sb: Admin, id: string, { store_product_id, price_usd, currency }: Product): Promise<{ offer: string; whopLinks: string[]; price: number }> {
  // The rule of the checkout page and of the webhook.
  if (!bookingAllowed("live")) {
    throw new Error("the booking of real sales is off in the settings used here (PAYMENTS_LIVE_BOOKING_ENABLED must be exactly true, or unset or empty with payments.live_booking_enabled true in the settings): the book page would offer the book, the checkout would refuse, and a payment made at the provider's own address would not be booked. Look at the value of the running site too: this program cannot see it");
  }
  if (!store_product_id?.trim()) throw new Error("product has no store_product_id: a sale of it could not be booked");
  // The rule of the checkout itself.
  const price = productPriceUsd(price_usd);
  if (price === null) throw new Error("product has no price_usd above 0");
  if (!currency || !isAllowedCurrency(currency)) throw new Error(`product currency ${currency ?? "is empty"}, but sales arrive in another one: buyers would pay and get no book`);
  const { data, error } = await sb.from("product_rails").select("provider, weight, checkout_url, active").eq("product_id", id);
  if (error) throw new Error(`payment rail lookup failed: ${error.message}`);
  // The checkout's own rules. One rail it cannot use stops the checkout of the whole book.
  const rails = resolveCheckoutRails(data, {
    isEnabledProvider: isEnabledPaymentProvider,
    verifiedProviders: verifiedProviderNames(),
    checkoutMode: "live",
    checkoutUrlProblem: (raw, mode) => railUrlProblem(raw, mode, true),
  });
  if (rails.kind === "malformed") throw new Error(`product has an active payment rail that the checkout refuses (${rails.reason}): nobody could buy it`);
  const { usable } = rails;
  if (usable.length === 0) throw new Error("product has no active payment rail of a provider that is switched on and whose payment notices we can receive: nobody could buy it. Is EXPAN_SETTINGS_PROVIDERS set here?");
  // Whop's payment notice names the book by Whop's own product id and by nothing else. With another id here, the buyer pays and the sale is refused.
  // The webhook reads an id of at most 120 characters, "prod_" included.
  if (usable.some((rail) => rail.provider === "whop") && !/^prod_[A-Za-z0-9]{1,115}$/.test(store_product_id)) {
    throw new Error(`store_product_id is "${store_product_id}", but Whop names its products prod_ with letters and digits, and the webhook reads at most 120 characters: buyers would pay and get no book`);
  }
  return {
    offer: `Compare with the provider: product ${store_product_id}, ${price.toFixed(2)} ${currency.toUpperCase()} at ${usable.map((rail) => `${rail.provider} ${rail.checkout_url}`).join(", ")}`,
    whopLinks: usable.filter((rail) => rail.provider === "whop").map((rail) => rail.checkout_url),
    price,
  };
}

/** Asks Whop what its links sell. A difference refuses the launch; no answer is said in the returned text, because then only a person compares. */
async function assertWhopSellsIt(links: readonly string[], price: number, { store_product_id, currency }: Product): Promise<string> {
  const said: string[] = [];
  for (const link of links) {
    const found = await compareWhopOffer(link, { storeProductId: store_product_id as string, priceUsd: price, currency: currency as string }, GLOBAL.payments.sync_http_timeout_ms);
    if (found.kind === "different") throw new Error(`Whop sells something else at ${link} than this book: ${found.reason}. Buyers would pay and get no book, or another one`);
    said.push(found.kind === "same" ? `Whop confirms product, price and currency of ${link}.` : `NOT CHECKED WITH WHOP, ${link}: ${found.reason}. Look in Whop's dashboard: the same product, price and currency, paid once, and on sale.`);
  }
  return said.join(" ");
}

/** The R2 copy and the Supabase file behind it must both be the approved release: the download does not compare bytes. Returns why no trial copy was made, or null. */
async function assertServedFiles(sb: Admin, { release_path: path, release_sha256 }: Product): Promise<string | null> {
  if (!path) throw new Error("product has no release_path");
  const approved = release_sha256?.trim().toLowerCase();
  if (releaseKeyFingerprint(path) !== approved) {
    throw new Error("the address of the release file does not hold its approved SHA-256, or has a part or character that is not allowed; upload the file to release/<sha256>/<file name> and set release_path to that");
  }
  const r2 = getR2StorageAdapter(sb as unknown as SupabaseStorageAdmin, GLOBAL.delivery.bucket);
  if (!r2) throw new Error("the R2 settings are missing (R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET_NAME)");
  const url = await r2.createSignedDownloadUrl(path, GLOBAL.delivery.signed_url_seconds);
  if (!url) {
    throw new Error("R2 gave no current copy of the release file; the lines above say why (to copy it, run scripts/sync-supabase-to-r2.ts for it first)");
  }
  await assertApprovedBytes("R2", url, approved);
  // Signed only now: a link made before the first download can expire while a large file is read.
  const fallback = new SupabaseStorageAdapter(sb as unknown as SupabaseStorageAdmin, GLOBAL.delivery.bucket);
  const fallbackUrl = async (): Promise<string> => {
    const signed = await fallback.createSignedDownloadUrl(path, GLOBAL.delivery.signed_url_seconds);
    if (!signed) throw new Error("Supabase Storage gave no link to the release file; the lines above say why");
    return signed;
  };
  await assertApprovedBytes("Supabase Storage", await fallbackUrl(), approved);
  if (!GLOBAL.watermark.enabled) return "the mark is off (watermark.enabled): no trial copy was made";
  if (!isPdfRelease(path)) return "this release is not a PDF: it is sold without a mark, and no trial copy was made";
  await assertCanBeMarked(await fallbackUrl(), approved as string);
  return null;
}

/** Marks every page, because a buyer's key can choose any of them. The key is random: the site's own key stays on the site. */
async function assertCanBeMarked(url: string, approvedSha256: string): Promise<void> {
  const { max_source_mb, placement_count, job_budget_ms } = GLOBAL.watermark;
  const pdf = await readAtMost(url, max_source_mb * 1024 * 1024, GLOBAL.payments.sync_http_timeout_ms).catch((err: unknown) => {
    throw new Error(`the book could not be read for a trial copy: ${err instanceof Error ? err.message : "unknown error"}`, { cause: err });
  });
  if (sha256Hex(pdf) !== approvedSha256) throw new Error("the book read for a trial copy is not the approved release: the file changed during the checks, run it again");
  try {
    const sale = { provider: "trial", saleId: "trial", productId: "trial" };
    const placementCount = Math.max(placement_count, (await readMarks(pdf)).pageCount);
    const began = performance.now();
    await markForBuyer({ pdf, approvedSha256, sale, key: randomBytes(32), keyVersion: 1, placementCount });
    const took = Math.round(performance.now() - began);
    // The other half is for the server, which can be slower than this computer and also reads, stores and sends. A job that runs out
    // of time leaves a buyer who has paid without the book.
    if (took > job_budget_ms / 2) throw new Error(`it took ${took} ms, more than half of the ${job_budget_ms} ms a copy may take (watermark.job_budget_ms)`);
  } catch (err) {
    if (err instanceof RangeError) throw new Error(`the trial copy could not be made: this computer has not enough memory, or the book is damaged (${err.message})`, { cause: err });
    throw new Error(`no marked copy can be made of this book: ${err instanceof Error ? err.message : "unknown error"}`, { cause: err });
  }
}

async function assertApprovedBytes(store: string, url: string, approved: string | undefined): Promise<void> {
  const served = await servedSha256(store, url);
  if (served !== approved) throw new Error(`the file buyers would get from ${store} is not the approved release (its SHA-256 is ${served})`);
}

/** Downloads the file and returns its SHA-256. The signed address is a secret, so no error names it. */
function servedSha256(store: string, url: string): Promise<string> {
  return sha256Of(url).catch((err: unknown) => {
    const why = err instanceof Error ? err.message.replaceAll(url, "[address]") : "unknown error";
    throw new Error(`the release file could not be downloaded from ${store}: ${why}`);
  });
}

/** Read piece by piece, so a large file, for example an audio book, is never held in memory whole. */
async function sha256Of(url: string): Promise<string> {
  const res = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(GLOBAL.payments.sync_http_timeout_ms) });
  if (!res.ok) {
    await res.body?.cancel();
    throw new Error(`HTTP ${res.status} ${res.statusText}`.trim());
  }
  if (!res.body) throw new Error("the answer holds no file");
  const hash = createHash("sha256");
  for await (const chunk of res.body) hash.update(chunk);
  return hash.digest("hex");
}

/** Runs every check, then launches when asked. Returns the line to print. Throws when the launch is refused. */
export async function launchProduct(args: LaunchArgs): Promise<string> {
  const ref = databaseRef(process.env.SUPABASE_URL);
  if (!ref) throw new Error("SUPABASE_URL is not a Supabase project address");
  if (args.apply && args.database !== ref) throw new Error(`--database ${args.database} is not the configured database ${ref}`);
  const sb = await getSupabaseAdmin();
  if (!sb) throw new Error("SUPABASE_SECRET_KEY is not set");

  // Read before the checks. The update below names this release and creator (consents and terms are
  // the creator's), so a change in between is not launched unchecked.
  const product = await readProduct(sb, args.productId);
  await assertLaunchConsents(args.productId);
  const sellable = await assertSellable(sb, args.productId, product);
  const offerNow = async (): Promise<string> => [sellable.offer, await assertWhopSellsIt(sellable.whopLinks, sellable.price, product)].filter(Boolean).join(". ");
  const offer = await offerNow();
  const unmarked = await assertServedFiles(sb, product);
  if (unmarked) console.warn(unmarked);
  if (args.apply && unmarked && !args.withoutMark) throw new Error(`${unmarked}. Correct the settings, or add --without-mark if buyers are meant to get copies without a mark`);
  const checks = unmarked ? `every other check passes, but ${unmarked}` : "every check passes";
  if (product.checkout_mode === "live") return `${args.productId} is already live on ${ref}; ${checks}. ${offer}`;
  if (!args.apply) return `${args.productId} can go live on ${ref}${unmarked ? `, but only with --without-mark: ${unmarked}` : ""}. Dry run: nothing was changed. ${offer}`;

  // The rails are rows of their own, so the update below cannot ask for them. They are read once more, right before it.
  if ((await assertSellable(sb, args.productId, product)).offer !== sellable.offer) throw new Error("a payment rail changed during the checks; nothing was launched, run it again");

  // Reading the files can take minutes. What is printed is Whop's answer of now, or that there was none.
  const launchedOffer = await offerNow();

  const update = sb
    .from("products")
    .update({ checkout_mode: "live" })
    .eq("id", args.productId)
    .eq("creator_id", product.creator_id)
    .eq("release_sha256", product.release_sha256 as string)
    .eq("release_path", product.release_path as string)
    // What was checked and shown is what goes on sale.
    .eq("store_product_id", product.store_product_id as string)
    .eq("price_usd", product.price_usd as string | number)
    .eq("currency", product.currency as string);
  const mode = product.checkout_mode;
  const { data, error } = await (mode === null ? update.is("checkout_mode", null) : update.eq("checkout_mode", mode)).select("id");
  if (error) throw new Error(`the database refused the launch: ${error.message}`);
  if (data?.length !== 1) throw new Error("the product changed during the checks; nothing was launched, run it again");
  return `${args.productId} is live on ${ref}. ${launchedOffer}`;
}

/** Prints one line and returns the exit code. */
export async function runCli(argv: readonly string[]): Promise<0 | 1 | 2> {
  const args = parseLaunchArgs(argv);
  if (!args) {
    console.error(USAGE);
    return 2;
  }
  try {
    console.log(await launchProduct(args));
    return 0;
  } catch (err) {
    console.error(`launch refused: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
}

if (isDirectRun(process.argv[1], import.meta.url)) process.exitCode = await runCli(process.argv.slice(2));
