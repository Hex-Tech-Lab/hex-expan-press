// Pairwise (PICT) test for the checkout page's active-rail count, rail provider, Paddle overlay (option B, fail closed on ambiguity) and the sale rule.
// Model: docs/testing/pairwise/checkout_page_rails.model.txt
// Rows:  docs/testing/pairwise/checkout_page_rails.rows.tsv (every generated row is asserted below)
// Expected outcomes come from expectedOutcome() below, written from the specification, not from page.tsx.
import { renderToStaticMarkup } from "react-dom/server";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fetchCheckoutProduct } from "../../../../src/components/storefront/storefront";
import { GLOBAL } from "../../../../../payments/src/settings_registry";
import CheckoutPage from "../page";

// Every provider has live credentials here; the refusal without them is tested in page_sandbox_origin.test.ts.
vi.mock("../../../../../payments/src/settings_registry", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../../../payments/src/settings_registry")>();
  const { providerInMode } = await import("../../../api/billing/checkout/__tests__/support/provider_in_mode");
  return { ...actual, paymentProviderSetting: (name: string) => providerInMode(name, actual.paymentProviderSetting(name), "live") };
});

// A live sale also needs the provider's verification to have passed; the real config says not yet.
vi.mock("../../../../../payments/config/routing", async (importOriginal) => {
  const { everyProviderRouted } = await import("../../../api/billing/checkout/__tests__/support/provider_in_mode");
  return everyProviderRouted(await importOriginal<typeof import("../../../../../payments/config/routing")>());
});

vi.mock("server-only", () => ({}));

const block = vi.hoisted(() => ({ saleBlock: vi.fn() }));
vi.mock("../../../../../payments/src/sale_block", () => block);

const site = vi.hoisted(() => ({ deliveryGaps: vi.fn() }));
vi.mock("../../../../../payments/src/delivery_gaps", () => site);

vi.mock("../../../../src/components/storefront/storefront", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../../src/components/storefront/storefront")>();
  return {
    ...actual,
    NOINDEX: { index: false },
    StorefrontFooter: "StorefrontFooter",
    fetchCheckoutProduct: vi.fn(),
    isWorkingTitle: () => false,
    priceOf: () => 39,
  };
});

vi.mock("../../../../src/components/storefront/buyer-email-step", () => ({ BuyerEmailStep: "BuyerEmailStep" }));

vi.mock("next/navigation", () => ({
  notFound: vi.fn(() => {
    throw new Error("NEXT_NOT_FOUND");
  }),
}));

// The page reads the request host for every product (the pay-test origin gate, PR 174). These rows run on the live origin.
vi.mock("next/headers", () => ({
  headers: async () => new Headers({ host: "pay.expanpress.com" }),
}));

const ROWS_PATH = fileURLToPath(new URL("../../../../../docs/testing/pairwise/checkout_page_rails.rows.tsv", import.meta.url));
const EXPECTED_ROW_COUNT = 8;
// The seeded row: a single Paddle rail whose overlay is unusable.
const SEEDED_ROW: Row = { rails: "one", provider: "paddle", overlay: "unusable", book: "sellable", site: "ready" };
const OVERLAY_LOG = "[checkout] paddle overlay unavailable";
const MULTI_RAIL_WARN = "[checkout] more than one active rail";
const TOKEN = "live_tok_123";
const ENVIRONMENT = "production";

type Rails = "one" | "two";
type Provider = "paddle" | "creem";
type Overlay = "usable" | "unusable";
type Book = "sellable" | "blocked" | "no_answer";
type Site = "ready" | "not_ready";
type Row = { rails: Rails; provider: Provider; overlay: Overlay; book: Book; site: Site };
const ANSWER = {
  sellable: { checked: true, reason: null },
  blocked: { checked: true, reason: "release hash mismatch" },
  no_answer: { checked: false, fault: "down" },
};
const RULE_WARNING = { sellable: [], blocked: ["it may not be sold: release hash mismatch"], no_answer: ["could not check whether"] };

type Node = { type?: unknown; props?: Record<string, unknown> } | string | number | boolean | null | undefined | Node[];

function walk(node: Node, visit: (el: { type?: unknown; props: Record<string, unknown> }) => void): void {
  if (node === null || node === undefined || typeof node !== "object") return;
  if (Array.isArray(node)) {
    node.forEach((n) => walk(n, visit));
    return;
  }
  const el = node as { type?: unknown; props: Record<string, unknown> };
  visit(el);
  walk(el.props.children as Node, visit);
}

function product(provider: Provider, rails: Rails) {
  return {
    creator: { handle: "ada", display_name: "Ada", is_house: false },
    usableRails: [
      { provider, weight: 100, checkout_url: "https://buy.example/rail" },
      ...(rails === "two" ? [{ provider: provider === "paddle" ? "creem" : "paddle", weight: 50, checkout_url: "https://buy.example/rail-2" }] : []),
    ],
    product: {
      id: "p1",
      title: "Book",
      slug: "book",
      description: null,
      currency: "USD",
      checkout_mode: "live",
      paddle_price_id: "pri_live_1",
      price_usd: "39.00",
      store_product_id: "sp_1",
      working_note: null,
      disclaimers: null,
      inside: null,
    },
  };
}

const render = (productId: string) =>
  CheckoutPage({
    params: Promise.resolve({ productId }),
    searchParams: Promise.resolve({}),
  });

// Reads the committed PICT rows (header first) into typed rows.
function loadRows(): Row[] {
  const [header, ...lines] = readFileSync(ROWS_PATH, "utf8").trim().split("\n");
  const cols = header.split("\t");
  return lines.map((line) => {
    const cells = line.split("\t");
    const r = Object.fromEntries(cols.map((c, i) => [c, cells[i]]));
    return { rails: r.rails as Rails, provider: r.provider as Provider, overlay: r.overlay as Overlay, book: r.book as Book, site: r.site as Site };
  });
}

// Oracle written from the specification (not from page.tsx):
//  - a site that is not ready: as a blocked book, but one error that names the setting, and the sale rule is not asked;
//  - a blocked book: no form, no merchant of record, and none of the rail or overlay lines;
//  - two active rails: no merchant of record, no overlay client, one fail-closed warn, no overlay error log;
//  - one rail, creem: merchant of record "Creem", no overlay client, no overlay log;
//  - one rail, paddle, overlay usable: merchant of record "Paddle.com", overlay client passed, no logs;
//  - one rail, paddle, overlay unusable: merchant of record "Paddle.com", no overlay client, one overlay-unavailable log.
function expectedOutcome(row: Row) {
  if (row.site === "not_ready" || row.book === "blocked") return { morName: null, paddleClient: undefined, multiRailWarns: 0, overlayLogs: 0 };
  if (row.rails === "two") {
    return { morName: null, paddleClient: null, multiRailWarns: 1, overlayLogs: 0 };
  }
  const morName = row.provider === "paddle" ? "Paddle.com" : "Creem";
  if (row.provider === "creem") return { morName, paddleClient: null, multiRailWarns: 0, overlayLogs: 0 };
  if (row.overlay === "usable") {
    return { morName, paddleClient: { token: TOKEN, environment: ENVIRONMENT }, multiRailWarns: 0, overlayLogs: 0 };
  }
  return { morName, paddleClient: null, multiRailWarns: 0, overlayLogs: 1 };
}

const ROWS = loadRows();

describe("checkout page: active rail count, provider and overlay (PICT pairwise)", () => {
  let errorSpy: ReturnType<typeof vi.spyOn>;
  let warnSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    // Live booking (S3) on: these rows test rail count and overlay, not the switch (pinned in page.test.ts).
    vi.stubEnv("PAYMENTS_LIVE_BOOKING_ENABLED", "true");
  });

  afterEach(() => {
    errorSpy.mockRestore();
    warnSpy.mockRestore();
    vi.unstubAllEnvs();
  });

  it(`the committed rows match the generated count (${EXPECTED_ROW_COUNT})`, () => {
    expect(ROWS).toHaveLength(EXPECTED_ROW_COUNT);
  });

  it("the committed rows include the seeded single-Paddle, overlay-unusable row", () => {
    expect(ROWS).toContainEqual(SEEDED_ROW);
  });

  it.each(ROWS.map((r) => [`${r.rails} rail(s), ${r.provider}, overlay ${r.overlay}, book ${r.book}, site ${r.site}`, r] as const))("%s", async (_label, row) => {
    const o = GLOBAL.payments.paddle.overlay;
    vi.stubEnv(o.client_token_env, row.overlay === "usable" ? TOKEN : "");
    vi.stubEnv(o.environment_env, ENVIRONMENT);
    vi.mocked(fetchCheckoutProduct).mockResolvedValue(product(row.provider, row.rails) as never);
    block.saleBlock.mockReset().mockResolvedValue(ANSWER[row.book]);
    const ready = row.site === "ready";
    site.deliveryGaps.mockReturnValue(ready ? [] : ["DUB_API_KEY is not set"]);
    const sold = ready && row.book !== "blocked";

    const tree = await render("p1");
    const html = renderToStaticMarkup(tree);
    const steps: Array<Record<string, unknown>> = [];
    walk(tree as unknown as Node, (el) => {
      if (el.type === "BuyerEmailStep") steps.push(el.props);
    });

    const want = expectedOutcome(row);
    if (want.morName === null) {
      expect(html).not.toContain("Merchant of Record");
    } else {
      expect(html).toContain(`Your order is processed by ${want.morName}, which acts as Merchant of Record.`);
    }
    expect(steps).toHaveLength(sold ? 1 : 0);
    expect(html.includes("Coming soon")).toBe(!sold);
    expect(html).not.toContain("DUB_API_KEY");
    expect(block.saleBlock).toHaveBeenCalledTimes(ready ? 1 : 0);
    const gapErrors = errorSpy.mock.calls.map(String).filter((line: string) => line.includes("cannot book a sale or send a book: DUB_API_KEY is not set"));
    expect(gapErrors).toHaveLength(ready ? 0 : 1);
    expect(steps[0]?.paddleClient).toEqual(want.paddleClient);
    const ruleWarnings = warnSpy.mock.calls.map(String).filter((line: string) => line.includes("checkout page: "));
    expect(ruleWarnings).toEqual((ready ? RULE_WARNING[row.book] : []).map((text) => expect.stringContaining(text)));
    const multiWarns = warnSpy.mock.calls.filter((args: unknown[]) => String(args[0]).startsWith(MULTI_RAIL_WARN));
    expect(multiWarns).toHaveLength(want.multiRailWarns);
    const overlayErrors = errorSpy.mock.calls.filter((args: unknown[]) => String(args[0]).startsWith(OVERLAY_LOG));
    expect(overlayErrors).toHaveLength(want.overlayLogs);
  });
});
