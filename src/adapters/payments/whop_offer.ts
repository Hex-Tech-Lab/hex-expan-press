/**
 * whop_offer.ts: what Whop really sells behind a payment link, compared with the book that is about to go on sale.
 * The link names a price at Whop, and the payment notice names that price's product. When it is not the product of the book here, the
 * buyer pays and the sale is refused, or another book is delivered. Only Whop knows which product a price belongs to, so it is asked.
 */
import { WhopError } from "@whop/sdk";
import { paymentProviderSetting } from "../../../payments/src/settings_registry.ts";
import { isWhopPurchaseUrl, PLAN_ID_RE, sdkWhopCheckoutApi, whopRailRefFromUrl, type WhopCheckoutApi } from "./whop_checkout.ts";

/** What the book's row promises. */
export interface BookOffer {
  storeProductId: string;
  priceUsd: number;
  currency: string;
}

/**
 * `same`: Whop sells exactly this book at this price. `different`: it does not, and `reason` says in what.
 * `unknown`: Whop could not be asked or did not say, so a person has to compare.
 */
export type OfferComparison = { kind: "same" } | { kind: "different" | "unknown"; reason: string };

/** The states in which Whop sells a price. A state we do not know is no confirmation. */
const ON_SALE: ReadonlySet<unknown> = new Set(["visible", "hidden", "quick_link"]);

const unknown = (reason: string): OfferComparison => ({ kind: "unknown", reason });

/** Compares one live payment link of Whop with the book. Never throws. Each of the two questions to Whop gets `timeoutMs`. */
export async function compareWhopOffer(link: string, book: BookOffer, timeoutMs: number, api?: WhopCheckoutApi): Promise<OfferComparison> {
  // A price number proves nothing on a page that is not Whop's: the buyer would pay there.
  if (!isWhopPurchaseUrl(link)) return { kind: "different", reason: "the link is not a page of whop.com" };
  const named = whopRailRefFromUrl(link);
  if (!named) return { kind: "different", reason: "the link names no price of Whop (…/plan_<id> or …/ch_<id>)" };
  let whop = api;
  if (!whop) {
    const setting = paymentProviderSetting("whop");
    // The sandbox does not know a live price, and its answer would prove nothing.
    if (setting?.provider_mode !== "live") return unknown("the settings used here are not Whop's live ones");
    const built = sdkWhopCheckoutApi(setting);
    if (!built.ok) return unknown(built.reason);
    whop = built.api;
  }
  try {
    const planId = named.kind === "plan" ? named.id : (await whop.retrieve(named.id, timeoutMs))?.variant?.id;
    if (typeof planId !== "string" || !PLAN_ID_RE.test(planId)) return unknown("Whop does not say which price the link sells");
    const plan = await whop.plan(planId, timeoutMs);
    if (!plan) return unknown("Whop gave an empty answer");
    const wanted: Array<[string, unknown, unknown]> = [
      ["product", plan.product === null ? "none" : plan.product?.id, book.storeProductId],
      ["price", plan.initial_price, book.priceUsd],
      ["currency", plan.currency?.toUpperCase(), book.currency.toUpperCase()],
      ["kind of payment", plan.billing_type, "one_time"],
    ];
    const wrong = wanted.filter(([, held, ours]) => held !== undefined && held !== null && held !== ours);
    if (plan.visibility === "archived") wrong.push(["state", "archived", "on sale"]);
    if (wrong.length > 0) return { kind: "different", reason: wrong.map(([name, held, ours]) => `${name} is ${String(held)}, not ${String(ours)}`).join("; ") };
    const silent = wanted.filter(([, held]) => held === undefined || held === null).map(([name]) => name);
    if (!ON_SALE.has(plan.visibility)) silent.push("whether the price is on sale");
    return silent.length > 0 ? unknown(`Whop does not show: ${silent.join(", ")}`) : { kind: "same" };
  } catch (err) {
    // The name and the status only: the text of an SDK error can repeat the request.
    const status = err instanceof WhopError && err.statusCode !== undefined ? ` ${err.statusCode}` : "";
    return unknown(`Whop could not be asked: ${err instanceof Error ? err.name : "unknown error"}${status}`);
  }
}
