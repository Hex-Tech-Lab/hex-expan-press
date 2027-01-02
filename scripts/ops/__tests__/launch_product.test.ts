import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

const m = vi.hoisted(() => ({ gate: vi.fn(), r2Configured: vi.fn(), sign: vi.fn(), signFallback: vi.fn(), admin: vi.fn(), fetch: vi.fn(), compare: vi.fn() }));
vi.mock("../../../src/adapters/payments/whop_offer.ts", () => ({ compareWhopOffer: m.compare }));
vi.mock("../../../payments/src/launch_gate.ts", () => ({ assertLaunchConsents: m.gate }));
vi.mock("../../../payments/src/supabase_admin.ts", () => ({ getSupabaseAdmin: m.admin }));
vi.mock("../../../src/adapters/storage/r2.adapter.ts", () => ({
  getR2StorageAdapter: () => (m.r2Configured() ? { createSignedDownloadUrl: m.sign } : null),
  SupabaseStorageAdapter: class { createSignedDownloadUrl = m.signFallback; },
}));

import { PDFDocument, PDFName, PDFString } from "@cantoo/pdf-lib";
import { GLOBAL, PAYMENT_PROVIDERS } from "../../../payments/src/settings_registry.ts";
import { databaseRef, launchProduct, parseLaunchArgs, runCli } from "../launch_product.ts";

const ID = "9a3b37eb-3aca-4bb9-b320-bafa3efdfbbc";
const REF = "abcdefghij";
const FILE = "%PDF-1.7 the approved release";
const SHA = createHash("sha256").update(FILE).digest("hex");
const PATH = `release/${SHA}/x.pdf`;
const SIGNED = "https://acc.r2.cloudflarestorage.com/b/release/x.pdf?X-Amz-Signature=s";
const FALLBACK = "https://abcdefghij.supabase.co/storage/v1/object/sign/release-files/x.pdf?token=t";
const MARKED = { productId: ID, apply: true, database: REF };
const APPLY = { ...MARKED, withoutMark: true };
type Row = Record<string, unknown>;
let row: Row | null;
let updates: Array<{ set: Row; where: Row }>;
let rails: { data: Row[] | null; error: { message: string } | null };
let duringChecks: () => void;
let updateError: { message: string } | null;

/** The rails of the product, and a products table with one row: an update changes it only when every filter still matches. */
function client() {
  return {
    from: (table: string) => ({
      select: () => table === "product_rails" ? { eq: async (id: string, value: unknown) => (id === "product_id" && value === ID ? rails : { data: [], error: null }) } : ({ eq: () => ({ maybeSingle: async () => ({ data: row && { ...row }, error: null }) }) }),
      update: (set: Row) => {
        const where: Row = {};
        const chain = {
          // As PostgREST does it: eq never matches null, is does.
          eq: (column: string, value: unknown) => ((where[column] = value ?? "eq.null matches nothing"), chain),
          is: (column: string, value: null) => ((where[column] = value), chain),
          select: async () => {
            updates.push({ set, where });
            if (updateError) return { data: null, error: updateError };
            const hit = Object.entries(where).every(([column, value]) => row?.[column] === value);
            if (hit) Object.assign(row!, set);
            return { data: hit ? [{ id: ID }] : [], error: null };
          },
        };
        return chain;
      },
    }),
  };
}

beforeEach(() => {
  row = { id: ID, creator_id: "creator-1", release_path: PATH, release_sha256: SHA, checkout_mode: "gated", store_product_id: "prod_Quiet1", price_usd: 9, currency: "USD" };
  rails = { data: [{ provider: "whop", checkout_url: "https://whop.com/checkout/plan_1", weight: 100, active: true }], error: null };
  updates = [];
  duringChecks = () => {};
  updateError = null;
  m.compare.mockReset().mockResolvedValue({ kind: "same" });
  m.gate.mockReset().mockImplementation(async () => duringChecks());
  m.r2Configured.mockReset().mockReturnValue(true);
  m.sign.mockReset().mockResolvedValue(SIGNED);
  m.signFallback.mockReset().mockResolvedValue(FALLBACK);
  m.fetch.mockReset().mockImplementation(async () => new Response(FILE));
  vi.stubGlobal("fetch", m.fetch);
  m.admin.mockReset().mockImplementation(async () => client());
  vi.stubEnv("SUPABASE_URL", `https://${REF}.supabase.co`);
  vi.stubEnv("PAYMENTS_LIVE_BOOKING_ENABLED", "true");
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("launch_product arguments", () => {
  it.each([
    [[ID], { productId: ID, apply: false }],
    [[ID, "--apply", "--database", REF], MARKED],
    [[ID, "--apply", "--database", REF, "--without-mark"], APPLY],
    [[ID, "--apply", "--database", REF, "--without-mark", "extra"], null],
    [[ID, "--without-mark"], null],
    [[], null],
    [["not-a-uuid"], null],
    [[ID, "--apply"], null],
    [[ID, "--apply", "--database"], null],
    [[ID, "--aply", "--database", REF], null],
    [[ID, "--apply", "--database", REF, "extra"], null],
    [[ID, "--apply", "--database", `https://${REF}.supabase.co`], null],
    [[ID, "--apply", "--database", REF.toUpperCase()], null],
  ])("%j", (argv, parsed) => expect(parseLaunchArgs(argv)).toEqual(parsed));

  it.each([
    [`https://${REF}.supabase.co`, REF],
    [`https://${REF}.supabase.co/`, REF],
    [`http://${REF}.supabase.co`, null],
    [`https://${REF}.supabase.co:8443`, null],
    [`https://${REF}.supabase.co/rest/v1`, null],
    [`https://${REF}.supabase.co?x=1`, null],
    [`https://${REF}.supabase.co#x`, null],
    [`https://user@${REF}.supabase.co`, null],
    [`https://${REF}.supabase.co.evil.test`, null],
    ["not a url", null],
    [undefined, null],
  ])("database ref of %s", (url, ref) => expect(databaseRef(url)).toBe(ref));
});

describe("launchProduct", () => {
  it("launches the checked release", async () => {
    await expect(launchProduct(APPLY)).resolves.toContain("is live");
    expect(m.gate).toHaveBeenCalledWith(ID);
    expect(updates).toEqual([
      { set: { checkout_mode: "live" }, where: { id: ID, creator_id: "creator-1", release_sha256: SHA, release_path: PATH, store_product_id: "prod_Quiet1", price_usd: 9, currency: "USD", checkout_mode: "gated" } },
    ]);
    expect(row?.checkout_mode).toBe("live");
  });

  it("changes nothing in a dry run", async () => {
    await expect(launchProduct({ productId: ID, apply: false })).resolves.toContain("nothing was changed");
    expect(m.gate).toHaveBeenCalledTimes(1);
    expect(updates).toEqual([]);
  });

  it("changes nothing when the book is already live, but still runs the checks", async () => {
    row!.checkout_mode = "live";
    await expect(launchProduct(APPLY)).resolves.toContain("already live");
    expect(m.gate).toHaveBeenCalledTimes(1);
    expect(updates).toEqual([]);
  });

  it.each<[string, () => void, string]>([
    ["the consent gate refuses", () => m.gate.mockRejectedValue(new Error("launch blocked: creator terms missing")), "creator terms missing"],
    ["R2 is not configured", () => m.r2Configured.mockReturnValue(false), "the R2 settings are missing"],
    ["R2 has no current copy", () => m.sign.mockResolvedValue(null), "R2 gave no current copy"],
    ["the product has no file", () => (row!.release_path = null), "no release_path"],
    ["the address holds no fingerprint", () => (row!.release_path = "release/x.pdf"), "does not hold its approved SHA-256"],
    ["the address names another file", () => (row!.release_path = `release/${"a".repeat(64)}/x.pdf`), "does not hold its approved SHA-256"],
    ["the product does not exist", () => (row = null), "product not found"],
    ["the key is missing", () => m.admin.mockResolvedValue(null), "SUPABASE_SECRET_KEY"],
    ["the URL is not a project", () => vi.stubEnv("SUPABASE_URL", "http://localhost:54321"), "not a Supabase project"],
    ["another database is configured", () => vi.stubEnv("SUPABASE_URL", "https://zzzzzzzzzz.supabase.co"), "is not the configured database"],
  ])("refuses and writes nothing when %s", async (_case, arrange, reason) => {
    arrange();
    await expect(launchProduct(APPLY)).rejects.toThrow(reason);
    expect(updates).toEqual([]);
  });

  it.each<[string, () => void, string]>([
    ["the consent gate refuses", () => m.gate.mockRejectedValue(new Error("launch blocked: creator terms missing")), "creator terms missing"],
    ["R2 is not configured", () => m.r2Configured.mockReturnValue(false), "the R2 settings are missing"],
    ["R2 has no current copy", () => m.sign.mockResolvedValue(null), "R2 gave no current copy"],
    ["the address holds no fingerprint", () => (row!.release_path = "release/x.pdf"), "does not hold its approved SHA-256"],
  ])("a dry run and a live book are refused too when %s", async (_case, arrange, reason) => {
    arrange();
    await expect(launchProduct({ productId: ID, apply: false })).rejects.toThrow(reason);
    row!.checkout_mode = "live";
    await expect(launchProduct(APPLY)).rejects.toThrow(reason);
  });

  it.each<[string, () => void, string]>([
    ["no store id", () => (row!.store_product_id = " "), "no store_product_id"],
    ["a name of our own in place of Whop's product id", () => (row!.store_product_id = "quiet_v1"), 'store_product_id is "quiet_v1", but Whop names its products prod_'],
    ["a space around the product id", () => (row!.store_product_id = " prod_Quiet1"), "Whop names its products prod_"],
    ["a product id longer than the webhook reads", () => (row!.store_product_id = `prod_${"A".repeat(116)}`), "the webhook reads at most 120 characters"],
    ["no price", () => (row!.price_usd = null), "no price_usd above 0"],
    ["a price of 0", () => (row!.price_usd = 0), "no price_usd above 0"],
    ["a price that is no number", () => (row!.price_usd = "nine"), "no price_usd above 0"],
    ["another currency", () => (row!.currency = "EUR"), "product currency EUR"],
    ["no currency", () => (row!.currency = null), "product currency is empty"],
    ["no rail", () => (rails.data = []), "no active payment rail"],
    ["only a rail of a provider that is switched off", () => (rails.data = [{ provider: "polar", checkout_url: "https://polar.sh/x", weight: 1, active: true }]), "no active payment rail"],
    ["only a rail that is switched off", () => (rails.data![0].active = false), "no active payment rail"],
    ["an empty payment address", () => (rails.data![0].checkout_url = ""), "the checkout refuses (invalid_checkout_url)"],
    ["a payment address without https", () => (rails.data![0].checkout_url = "http://whop.com/checkout/plan_1"), "the checkout refuses (invalid_checkout_url)"],
    ["the address of the provider's test site", () => (rails.data![0].checkout_url = "https://sandbox.whop.com/checkout/plan_1"), "the checkout refuses (invalid_checkout_url)"],
    ["a provider whose payment notices have no usable address", () => {
      const registry = PAYMENT_PROVIDERS as unknown as Record<string, { route: unknown }>;
      const original = registry.whop;
      registry.whop = { ...original, route: "a/b" };
      onTestFinished(() => { registry.whop = original; });
    }, "no active payment rail"],
    ["rails that cannot be read", () => (rails = { data: null, error: { message: "timeout" } }), "payment rail lookup failed: timeout"],
  ])("a book with %s cannot be sold: nothing is launched, and a live book is refused too", async (_case, arrange, reason) => {
    arrange();
    await expect(launchProduct(APPLY)).rejects.toThrow(reason);
    row!.checkout_mode = "live";
    await expect(launchProduct(APPLY)).rejects.toThrow(reason);
    expect(updates).toEqual([]);
  });

  it("shows price, currency and payment address, so that a person can compare them with the provider", async () => {
    row!.price_usd = "9.00";
    row!.currency = "usd";
    const offer = "Compare with the provider: product prod_Quiet1, 9.00 USD at whop https://whop.com/checkout/plan_1";
    await expect(launchProduct({ productId: ID, apply: false })).resolves.toContain(offer);
    await expect(launchProduct(APPLY)).resolves.toContain(offer);
    await expect(launchProduct(APPLY)).resolves.toContain(offer); // already live
  });

  it("asks Whop about the book's own link, and says that Whop confirms it", async () => {
    row!.price_usd = "9.00";
    await expect(launchProduct(APPLY)).resolves.toContain("plan_1. Whop confirms product, price and currency of https://whop.com/checkout/plan_1.");
    const question = ["https://whop.com/checkout/plan_1", { storeProductId: "prod_Quiet1", priceUsd: 9, currency: "USD" }, expect.any(Number)];
    expect(m.compare.mock.calls).toEqual([question, question]); // before the files are read, and right before the book goes on sale
  });

  it("says so when Whop answers the first question and not the second", async () => {
    m.compare.mockResolvedValueOnce({ kind: "same" }).mockResolvedValue({ kind: "unknown", reason: "Whop could not be asked: TypeError" });
    const line = await launchProduct(APPLY);
    expect(line).toContain("is live");
    expect(line).toContain("NOT CHECKED WITH WHOP");
    expect(line).not.toContain("Whop confirms");
  });

  it("launches nothing when Whop's offer changes while the files are read", async () => {
    m.compare.mockResolvedValueOnce({ kind: "same" }).mockResolvedValue({ kind: "different", reason: "price is 8, not 9" });
    await expect(launchProduct(APPLY)).rejects.toThrow("price is 8, not 9");
    expect(updates).toEqual([]);
  });

  it("refuses a link that sells something else, in a dry run and for a live book too", async () => {
    m.compare.mockResolvedValue({ kind: "different", reason: "product is prod_Other, not prod_Quiet1" });
    const refusal = "Whop sells something else at https://whop.com/checkout/plan_1 than this book: product is prod_Other, not prod_Quiet1";
    await expect(launchProduct(APPLY)).rejects.toThrow(refusal);
    await expect(launchProduct({ productId: ID, apply: false })).rejects.toThrow(refusal);
    row!.checkout_mode = "live";
    await expect(launchProduct(APPLY)).rejects.toThrow(refusal);
    expect(updates).toEqual([]);
  });

  it("launches when Whop cannot be asked, and says that a person has to compare", async () => {
    m.compare.mockResolvedValue({ kind: "unknown", reason: "missing WHOP_LIVE_API_KEY" });
    await expect(launchProduct(APPLY)).resolves.toContain("NOT CHECKED WITH WHOP, https://whop.com/checkout/plan_1: missing WHOP_LIVE_API_KEY. Look in Whop's dashboard: the same product, price and currency, paid once, and on sale.");
    expect(row?.checkout_mode).toBe("live");
  });

  it("asks both stores for the product's own release file", async () => {
    await launchProduct({ productId: ID, apply: false });
    expect(m.sign).toHaveBeenCalledExactlyOnceWith(PATH, expect.any(Number));
    expect(m.signFallback).toHaveBeenCalledExactlyOnceWith(PATH, expect.any(Number));
  });

  it("signs the Supabase link only after the R2 file is read in full, so a slow download cannot outlast it", async () => {
    let r2Read = false;
    m.fetch.mockImplementation(async (url: string) =>
      url === FALLBACK
        ? new Response(FILE)
        : new Response(new ReadableStream({ start: (c) => c.enqueue(new TextEncoder().encode(FILE)), pull: (c) => { r2Read = true; c.close(); } }, { highWaterMark: 0 })));
    let readWhenSigned: boolean | undefined;
    m.signFallback.mockImplementation(async () => ((readWhenSigned = r2Read), FALLBACK));
    await launchProduct({ productId: ID, apply: false });
    expect(readWhenSigned).toBe(true);
  });

  it.each<[string, () => void, string]>([
    ["was replaced", () => m.fetch.mockImplementation(async (url: string) => new Response(url === FALLBACK ? "another file" : FILE)), "would get from Supabase Storage is not the approved release"],
    ["has no link", () => m.signFallback.mockResolvedValue(null), "Supabase Storage gave no link"],
    ["cannot be read", () => m.fetch.mockImplementation(async (url: string) => (url === FALLBACK ? Promise.reject(new Error(`no answer from ${FALLBACK}`)) : new Response(FILE))), "could not be downloaded from Supabase Storage: no answer from [address]"],
  ])("refuses when the R2 copy is right but the Supabase file %s", async (_case, arrange, reason) => {
    arrange();
    await expect(launchProduct(APPLY)).rejects.toThrow(reason);
    row!.checkout_mode = "live";
    await expect(launchProduct(APPLY)).rejects.toThrow(reason);
    expect(updates).toEqual([]);
  });

  it.each<[string, () => void, string]>([
    ["other bytes", () => m.fetch.mockResolvedValue(new Response("another file")), "is not the approved release"],
    ["an empty file", () => m.fetch.mockResolvedValue(new Response("")), "is not the approved release"],
    ["an answer without a body", () => m.fetch.mockResolvedValue(new Response(null)), "the answer holds no file"],
    ["a download that breaks off", () => m.fetch.mockResolvedValue(new Response(new ReadableStream({ pull: (c) => c.error(new Error("socket closed")) }))), "could not be downloaded from R2: socket closed"],
    ["an error page", () => m.fetch.mockResolvedValue(new Response("denied", { status: 403, statusText: "Forbidden" })), "HTTP 403 Forbidden"],
    ["no answer", () => m.fetch.mockRejectedValue(new Error(`fetch failed for ${SIGNED}`)), "could not be downloaded from R2: fetch failed for [address]"],
  ])("launches nothing when the buyer's address gives %s, and a live book is refused too", async (_case, arrange, reason) => {
    arrange();
    const refused = await launchProduct(APPLY).then(() => "", (err: Error) => err.message);
    expect(refused).toContain(reason);
    expect(refused).not.toContain("X-Amz-Signature");
    expect(updates).toEqual([]);
    arrange();
    row!.checkout_mode = "live";
    await expect(launchProduct(APPLY)).rejects.toThrow(reason);
  });

  it("follows no redirect to either store, and reads the fingerprint in any letter case", async () => {
    row!.release_sha256 = SHA.toUpperCase();
    await expect(launchProduct({ productId: ID, apply: false })).resolves.toContain("can go live");
    expect(m.fetch.mock.calls).toEqual([SIGNED, FALLBACK].map((url) => [url, expect.objectContaining({ redirect: "error", signal: expect.any(AbortSignal) })]));
  });

  it("launches a product that has no checkout mode yet", async () => {
    row!.checkout_mode = null;
    await expect(launchProduct(APPLY)).resolves.toContain("is live");
    expect(row?.checkout_mode).toBe("live");
  });

  it.each(["release_sha256", "release_path", "checkout_mode", "creator_id", "store_product_id", "price_usd", "currency"])("launches nothing when %s changes during the checks", async (column) => {
    duringChecks = () => (row![column] = "changed");
    await expect(launchProduct(APPLY)).rejects.toThrow("changed during the checks");
    expect(row?.checkout_mode).not.toBe("live");
  });

  it("launches nothing when the payment address changes while the files are read", async () => {
    m.signFallback.mockImplementation(async () => {
      rails.data![0].checkout_url = "https://whop.com/checkout/plan_2";
      return FALLBACK;
    });
    await expect(launchProduct(APPLY)).rejects.toThrow("a payment rail changed during the checks");
    expect(updates).toEqual([]);
  });

  it("reports the database trigger's refusal", async () => {
    updateError = { message: "launch blocked for product" };
    await expect(launchProduct(APPLY)).rejects.toThrow("the database refused the launch: launch blocked for product");
  });
});

/** A tagged book of this many pages. */
async function taggedBook(pages: number): Promise<Uint8Array> {
  const doc = await PDFDocument.create({ updateMetadata: false });
  for (let i = 0; i < pages; i++) doc.addPage([400, 600]);
  const { context, catalog } = doc;
  catalog.set(PDFName.of("StructTreeRoot"), context.register(context.obj({ K: [context.obj({ S: "Document" })] })));
  catalog.set(PDFName.of("MarkInfo"), context.obj({ Marked: true }));
  catalog.set(PDFName.of("Lang"), PDFString.of("en"));
  catalog.set(PDFName.of("Metadata"), context.register(context.stream("<x/>")));
  return doc.save();
}

/** Pages 30 and 31 of 60 share one list of contents, so a code put on the first shows on the second too. */
async function bookWithSharedContents(): Promise<Uint8Array> {
  const doc = await PDFDocument.load(await taggedBook(60), { updateMetadata: false });
  const { context } = doc;
  const shared = context.register(context.obj([context.register(context.flateStream("q Q"))]));
  for (const page of [29, 30]) doc.getPage(page).node.set(PDFName.of("Contents"), shared);
  return doc.save();
}

describe("the switch that books real sales", () => {
  const before = GLOBAL.payments.live_booking_enabled;
  const REFUSAL = "the booking of real sales is off in the settings used here";
  beforeEach(() => void vi.spyOn(console, "error").mockImplementation(() => undefined));
  afterEach(() => {
    vi.mocked(console.error).mockRestore();
    GLOBAL.payments.live_booking_enabled = before;
  });

  it.each<[string, boolean | undefined]>([["false", true], ["", false], ["", undefined], ["TRUE", true], ["1", true]])("environment %j, settings %s: no launch, no dry run, and a live book says so too", async (value, setting) => {
    vi.stubEnv("PAYMENTS_LIVE_BOOKING_ENABLED", value);
    GLOBAL.payments.live_booking_enabled = setting;
    await expect(launchProduct(APPLY)).rejects.toThrow(REFUSAL);
    await expect(launchProduct({ productId: ID, apply: false })).rejects.toThrow(REFUSAL);
    Object.assign(row!, { checkout_mode: "live" });
    await expect(launchProduct({ productId: ID, apply: false })).rejects.toThrow(REFUSAL);
    expect(updates).toEqual([]);
  });

  it("counts from the settings when the environment says nothing", async () => {
    vi.stubEnv("PAYMENTS_LIVE_BOOKING_ENABLED", "");
    GLOBAL.payments.live_booking_enabled = true;
    await launchProduct(APPLY);
    expect(updates).toHaveLength(1);
  });

  it("is asked again right before the book goes on sale", async () => {
    m.signFallback.mockImplementation(async () => {
      vi.stubEnv("PAYMENTS_LIVE_BOOKING_ENABLED", "false");
      return FALLBACK;
    });
    await expect(launchProduct(APPLY)).rejects.toThrow(REFUSAL);
    expect(updates).toEqual([]);
  });
});

describe("a trial copy before the launch", () => {
  const files: Array<[string, () => Promise<Uint8Array>, string | null]> = [
    ["a tagged book", () => taggedBook(4), null],
    ["a book that is too short", () => taggedBook(2), "no marked copy can be made of this book: a book of 2 pages cannot carry 3 codes"],
    ["a book where one page in the middle cannot carry the code", bookWithSharedContents, "no marked copy can be made of this book: the marked copy is not complete"],
    ["a file that is no PDF", async () => new TextEncoder().encode("no pdf"), "no marked copy can be made of this book: the file cannot be read as a PDF"],
    ["a book that is too large", async () => new Uint8Array(1024 * 1024 + 1), "could not be read for a trial copy: the file is larger than 1048576 bytes"],
  ];
  const runs: Array<[string, string, typeof APPLY | typeof MARKED | { productId: string; apply: false }]> = [
    ["a dry run", "gated", { productId: ID, apply: false }],
    ["a launch", "gated", APPLY],
    ["a launch with the mark", "gated", MARKED],
    ["a check of a live book", "live", { productId: ID, apply: false }],
    ["a second launch with the mark", "live", MARKED],
  ];
  const cases = files.flatMap(([file, make, reason]) => runs.flatMap(([run, mode, args]) => [true, false].map((enabled) => ({ file, make, reason, run, mode, args, enabled }))));

  it.each(cases)("$file, $run, switch on: $enabled", async ({ make, reason, mode, args, enabled }) => {
    const before = { ...GLOBAL.watermark };
    onTestFinished(() => void Object.assign(GLOBAL.watermark, before));
    Object.assign(GLOBAL.watermark, { enabled, max_source_mb: 1 });
    const bytes = await make();
    const sha = createHash("sha256").update(bytes).digest("hex");
    Object.assign(row!, { release_sha256: sha, release_path: `release/${sha}/x.pdf`, checkout_mode: mode });
    m.fetch.mockImplementation(async () => new Response(bytes.slice()));
    const refused = await launchProduct(args).then(() => null, (err: Error) => err.message);
    if (enabled ? reason : args === MARKED) {
      expect(refused).toContain(enabled ? reason : "the mark is off");
      expect(updates).toEqual([]);
    } else {
      expect(refused).toBeNull();
      expect(updates).toHaveLength(args.apply && mode === "gated" ? 1 : 0);
    }
  });
});

it.each([[60_000, false], [60_001, true]])("a book that takes %i ms of 120000 to mark, refused: %s", async (took, refused) => {
  const before = { ...GLOBAL.watermark };
  onTestFinished(() => void Object.assign(GLOBAL.watermark, before));
  Object.assign(GLOBAL.watermark, { enabled: true, job_budget_ms: 120_000 });
  const clock = vi.spyOn(performance, "now").mockReturnValueOnce(1_000).mockReturnValueOnce(1_000 + took);
  onTestFinished(() => clock.mockRestore());
  const bytes = await taggedBook(4);
  const sha = createHash("sha256").update(bytes).digest("hex");
  Object.assign(row!, { release_sha256: sha, release_path: `release/${sha}/x.pdf`, checkout_mode: "gated" });
  m.fetch.mockImplementation(async () => new Response(bytes.slice()));
  const message = await launchProduct(MARKED).then(() => null, (err: Error) => err.message);
  if (refused) expect(message).toContain("it took 60001 ms, more than half of the 120000 ms");
  else expect(message).toBeNull();
  expect(updates).toHaveLength(refused ? 0 : 1);
});

it("a release that is not a PDF is launched without a trial copy, and says so", async () => {
  const before = { ...GLOBAL.watermark };
  onTestFinished(() => void Object.assign(GLOBAL.watermark, before));
  GLOBAL.watermark.enabled = true;
  const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  const bytes = new TextEncoder().encode("an epub");
  const sha = createHash("sha256").update(bytes).digest("hex");
  Object.assign(row!, { release_sha256: sha, release_path: `release/${sha}/x.epub`, checkout_mode: "gated" });
  m.fetch.mockImplementation(async () => new Response(bytes.slice()));
  await expect(launchProduct(MARKED)).rejects.toThrow("add --without-mark if buyers are meant to get copies without a mark");
  expect(updates).toEqual([]);
  await launchProduct(APPLY);
  expect(updates).toHaveLength(1);
  expect(warn.mock.calls.flat().join(" ")).toContain("not a PDF");
});

describe("the download for the trial copy", () => {
  it("has a link of its own, and a fault of the store is not blamed on the book", async () => {
    onTestFinished(() => void Object.assign(GLOBAL.watermark, { enabled: false }));
    GLOBAL.watermark.enabled = true;
    const second = `${FALLBACK}2`;
    m.signFallback.mockResolvedValueOnce(FALLBACK).mockResolvedValueOnce(second);
    m.fetch.mockImplementation(async (url: string) => (url === second ? new Response("busy", { status: 503, statusText: "Service Unavailable" }) : new Response(FILE)));
    await expect(launchProduct(APPLY)).rejects.toThrow("could not be read for a trial copy: HTTP 503 Service Unavailable");
    expect(m.fetch.mock.calls.map(([url]) => url)).toEqual([SIGNED, FALLBACK, second]);
    expect(updates).toEqual([]);
  });

  it("that brings other bytes than the approved ones is a changed file, not a bad book", async () => {
    onTestFinished(() => void Object.assign(GLOBAL.watermark, { enabled: false }));
    GLOBAL.watermark.enabled = true;
    const second = `${FALLBACK}2`;
    m.signFallback.mockResolvedValueOnce(FALLBACK).mockResolvedValueOnce(second);
    m.fetch.mockImplementation(async (url: string) => new Response(url === second ? "other bytes" : FILE));
    await expect(launchProduct(APPLY)).rejects.toThrow("the file changed during the checks");
    expect(updates).toEqual([]);
  });

  it("a RangeError is not blamed on the book alone", async () => {
    onTestFinished(() => void Object.assign(GLOBAL.watermark, { enabled: false }));
    GLOBAL.watermark.enabled = true;
    const load = vi.spyOn(PDFDocument, "load").mockRejectedValue(new RangeError("out of memory"));
    onTestFinished(() => load.mockRestore());
    m.fetch.mockImplementation(async () => new Response(FILE));
    await expect(launchProduct(APPLY)).rejects.toThrow("this computer has not enough memory, or the book is damaged (out of memory)");
  });

  it.each([["gated", "can go live on abcdefghij, but only with --without-mark: the mark is off"], ["live", "every other check passes, but the mark is off"]])("a dry run of a %s book says what is missing", async (mode, line) => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    row!.checkout_mode = mode;
    expect(await launchProduct({ productId: ID, apply: false })).toContain(line.replace("abcdefghij", REF));
  });

  it("says so when the mark is off, so a wrong setting is seen", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    onTestFinished(() => warn.mockRestore());
    await expect(launchProduct(MARKED)).rejects.toThrow("the mark is off");
    expect(updates).toEqual([]);
    await launchProduct(APPLY);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("no trial copy was made"));
  });
});

describe("launch_product exit codes", () => {
  it.each<[string, string[], () => void, number, string]>([
    ["launched", [ID, "--apply", "--database", REF, "--without-mark"], () => {}, 0, "is live"],
    ["the mark is off and nobody said so", [ID, "--apply", "--database", REF], () => {}, 1, "launch refused: the mark is off (watermark.enabled)"],
    ["a dry run that passed", [ID], () => {}, 0, "nothing was changed"],
    ["refused", [ID], () => m.sign.mockResolvedValue(null), 1, "launch refused: R2 gave no current copy"],
    ["another database", [ID, "--apply", "--database", "zzzzzzzzzz"], () => {}, 1, "is not the configured database"],
    ["wrong arguments", [ID, "--apply"], () => {}, 2, "usage:"],
  ])("%s", async (_case, argv, arrange, code, line) => {
    const print = vi.spyOn(console, "log").mockImplementation(() => {});
    const fail = vi.spyOn(console, "error").mockImplementation(() => {});
    onTestFinished(() => {
      vi.restoreAllMocks();
    });
    arrange();
    expect(await runCli(argv)).toBe(code);
    const [said, silent] = code === 0 ? [print, fail] : [fail, print];
    expect(said).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(line));
    expect(silent).not.toHaveBeenCalled();
  });
});
