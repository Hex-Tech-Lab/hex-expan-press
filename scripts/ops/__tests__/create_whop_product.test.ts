// The script that creates a book's product and price at Whop, against a small stand-in that answers as the sandbox did on 27 Dec 2026.
import { readdirSync, readFileSync } from "node:fs";
import { WhopError } from "@whop/sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createWhopProduct, parseWhopArgs, runCli, type Book, type WhopArgs, type Whops } from "../create_whop_product.ts";

const FOLDER = new URL("../whop_products/", import.meta.url);
const FILE = new URL("the_quiet_workshop.json", FOLDER).pathname;
const BOOK = JSON.parse(readFileSync(FILE, "utf8")) as Book;
const ACCOUNT = "biz_1";
const DRY: WhopArgs = { file: FILE, live: true, apply: false };
const APPLY: WhopArgs = { file: FILE, live: true, apply: true, account: ACCOUNT };

type Item = Record<string, unknown> & { id: string };
let products: Item[];
let prices: Item[];
/** Changes what is saved, as a service would that ignores or rewrites a value. */
let save: (item: Item) => Item;

function* pages(items: Item[]) {
  yield* items;
}
const find = (items: Item[]) => async ({ id }: { id: string }) => items.find((item) => item.id === id);
let denied: string[];
const whop = {
  permissions: { list: async ({ actions }: { actions: string }) => ({ data: actions.split(",").map((action) => ({ action, granted: !denied.includes(action) })) }) },
  accounts: { me: async () => ({ id: ACCOUNT, title: "ExpanPress", tax_remitted_by: "whop", tax_type: "exclusive" }) },
  products: {
    list: async () => pages(products),
    retrieve: find([]),
    // Whop takes the tax code by name, gives it back in words, and never gives back the welcome message setting.
    create: vi.fn(async ({ product_tax_code_id, send_welcome_message: _unseen, ...rest }: Record<string, unknown>) => {
      const words = String(product_tax_code_id).toLowerCase().replaceAll("_", " ").replace(/\b[a-z]/g, (c) => c.toUpperCase());
      products.push(save({ ...rest, id: `prod_${products.length + 1}`, product_tax_code: { name: words } }));
      return products.at(-1);
    }),
  },
  variants: {
    list: async ({ product_ids }: { product_ids: string[] }) => pages(prices.filter((p) => product_ids.includes(String(p.product_id)))),
    retrieve: find([]),
    create: vi.fn(async (request: Record<string, unknown>) => {
      const id = `plan_${prices.length + 1}`;
      prices.push(save({ ...request, id, purchase_url: `https://whop.com/checkout/${id}` }));
      return prices.at(-1);
    }),
  },
};
const client = whop as unknown as Whops;

async function run(args: WhopArgs, book: Book = BOOK) {
  const shown: string[] = [];
  const error = await createWhopProduct(client, book, args, (line) => void shown.push(line)).then(() => null, (err: Error) => err.message);
  return { text: shown.join("\n"), error };
}

beforeEach(() => {
  products = [];
  prices = [];
  save = (item) => item;
  denied = [];
  whop.products.retrieve = async ({ id }) => products.find((item) => item.id === id);
  whop.variants.retrieve = async ({ id }) => prices.find((item) => item.id === id);
  whop.products.create.mockClear();
  whop.variants.create.mockClear();
});
afterEach(() => vi.restoreAllMocks());

describe("creating a book at Whop", () => {
  it("a dry run shows the values and creates nothing", async () => {
    const { text, error } = await run(DRY);
    expect(error).toBeNull();
    expect(text).toContain("LIVE account biz_1");
    expect(text).toContain('"visibility": "hidden"');
    expect(text).toContain("nothing was created");
    expect([products, prices]).toEqual([[], []]);
  });

  it("creates both, hidden, one copy per buyer, and names the ids", async () => {
    const { text, error } = await run(APPLY);
    expect(error).toBeNull();
    expect(products).toEqual([expect.objectContaining({ title: BOOK.product.title, visibility: "hidden", global_affiliate_status: "disabled", member_affiliate_status: "disabled", account_id: ACCOUNT })]);
    expect(prices).toEqual([expect.objectContaining({ product_id: "prod_1", billing_type: "one_time", currency: "usd", initial_price: 9, stock: 1, unlimited_stock: false, allow_multiple_quantity: false, visibility: "hidden" })]);
    expect(text).toContain("product_id=prod_1");
    expect(text).toContain("purchase_url=https://whop.com/checkout/plan_1");
    expect(text).toContain("Check in the dashboard that no welcome message is sent");
    // A repeat by the SDK would make a second one.
    for (const create of [whop.products.create, whop.variants.create]) expect(create).toHaveBeenCalledExactlyOnceWith(expect.anything(), { maxRetries: 0 });
  });

  it("a second run creates nothing", async () => {
    await run(APPLY);
    expect((await run(APPLY)).error).toBeNull();
    expect((await run(DRY)).text).toContain("already there, prod_1");
    expect([products.length, prices.length]).toEqual([1, 1]);
  });

  it("goes on with the price when an earlier run stopped after the product", async () => {
    whop.variants.create.mockRejectedValueOnce(new Error("no answer"));
    const first = await run(APPLY);
    expect([first.error, first.text]).toEqual(["no answer", expect.stringContaining("product_id=prod_1")]);
    expect((await run(APPLY)).error).toBeNull();
    expect([products.length, prices.length]).toEqual([1, 1]);
  });

  it("a later run accepts that copies were sold, but not that there are more", async () => {
    await run(APPLY);
    prices[0].stock = 0;
    expect((await run(APPLY)).error).toBeNull();
    expect((await run(DRY)).error).toBeNull();
    prices[0].stock = 5;
    expect((await run(APPLY)).error).toContain("stock is 5, not 1");
  });

  it("a new price with fewer copies than asked is refused", async () => {
    save = (item) => ("stock" in item ? { ...item, stock: 0 } : item);
    expect((await run(APPLY)).error).toContain("stock is 0, not 1");
  });

  it("an archived product does not count, so a corrected one can be made", async () => {
    products = [{ id: "prod_old", title: BOOK.product.title, visibility: "archived" }];
    expect((await run(APPLY)).text).toContain("product_id=prod_2");
  });

  it("a book without a limit ignores the number Whop gives back", async () => {
    save = (item) => ("stock" in item ? { ...item, stock: 0 } : item);
    expect((await run(APPLY, { ...BOOK, price: { ...BOOK.price, stock: null } })).error).toBeNull();
    expect(prices[0]).toMatchObject({ unlimited_stock: true });
  });

  it.each([
    ["another account than the one named", { ...APPLY, account: "biz_2" }, () => undefined, "the key belongs to biz_1, not to biz_2", 0, 0],
    ["a product that Whop shows to everyone", APPLY, () => void (save = (item) => ({ ...item, visibility: "visible" })), 'visibility is "visible", not "hidden"', 1, 0],
    ["another tax code", APPLY, () => void (save = (item) => ({ ...item, product_tax_code: { name: "Books" } })), 'has the tax code "Books", not BOOKS_DIGITAL_DOWNLOAD', 1, 0],
    ["a key that cannot see hidden products", APPLY, () => void (denied = ["access_pass:basic:read"]), "the key lacks access_pass:basic:read", 0, 0],
    ["a price that Whop does not show", APPLY, () => void (save = ({ initial_price: _hidden, ...item }) => item), "initial_price is not shown", 1, 1],
    ["no tax code", APPLY, () => void (save = (item) => ({ ...item, product_tax_code: null })), 'has the tax code "none"', 1, 0],
    ["another price", APPLY, () => void (save = (item) => ("initial_price" in item ? { ...item, initial_price: 90 } : item)), "initial_price is 90, not 9", 1, 1],
    ["two products with this title", APPLY, () => void (products = [{ id: "prod_a", title: BOOK.product.title }, { id: "prod_b", title: BOOK.product.title }]), "Whop has 2 items named", 2, 0],
  ])("refuses %s", async (_name, args, prepare, message, productCount, priceCount) => {
    prepare();
    expect((await run(args)).error).toContain(message);
    expect([products.length, prices.length]).toEqual([productCount, priceCount]);
  });
});

describe("the command", () => {
  it("every reviewed file has the right shape", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    for (const name of readdirSync(FOLDER)) expect(await runCli([new URL(name, FOLDER).pathname, "--live"], async () => "key", () => client)).toBe(0);
  });

  it("asks for the live key without showing it, and never for the sandbox key", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.stubEnv("WHOP_SANDBOX_API_KEY", "box");
    const ask = vi.fn(async () => " typed ");
    const open = vi.fn(() => client);
    await runCli([FILE, "--live"], ask, open);
    expect(ask).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("LIVE"), true);
    await runCli([FILE, "--sandbox"], ask, open);
    expect(ask).toHaveBeenCalledOnce();
    expect(open.mock.calls).toEqual([[true, "typed"], [false, "box"]]);
  });

  it("says why it stopped", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.stubEnv("WHOP_SANDBOX_API_KEY", "");
    const refused = () => ({ ...whop, accounts: { me: async () => Promise.reject(new WhopError({ message: "bad key", statusCode: 401 })) } }) as unknown as Whops;
    expect(await runCli([FILE, "--live"], async () => "k", refused)).toBe(1);
    expect(err).toHaveBeenLastCalledWith(expect.stringMatching(/401 Unauthorized: .*bad key/s));
    expect(await runCli([FILE, "--live"], async () => " ")).toBe(1);
    expect(err).toHaveBeenLastCalledWith(expect.stringContaining("no key was typed"));
    expect(await runCli([FILE, "--sandbox"])).toBe(1);
    expect(err).toHaveBeenLastCalledWith(expect.stringContaining("WHOP_SANDBOX_API_KEY is not set"));
    expect(await runCli([FILE])).toBe(2);
  });

  it.each([
    [["book.json", "--live"], { file: "book.json", live: true, apply: false }],
    [["book.json", "--sandbox", "--apply", "--account", "biz_1"], { file: "book.json", live: false, apply: true, account: "biz_1" }],
    [["book.json", "--live", "--apply"], null],
    [["book.json", "--live", "--apply", "--account", "me"], null],
    [["book.json", "--live", "--sandbox"], null],
    [["book.txt", "--live"], null],
    [[], null],
  ])("reads the arguments %j", (argv, args) => {
    expect(parseWhopArgs(argv)).toEqual(args);
  });
});
