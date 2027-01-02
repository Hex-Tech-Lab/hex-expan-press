import type { Metadata } from "next";
import * as Sentry from "@sentry/nextjs";
import { headers } from "next/headers";
import { notFound } from "next/navigation";
import { BrandFrame, BrandWordmark } from "../../../src/components/brand/brand";
import { BuyerEmailStep } from "../../../src/components/storefront/buyer-email-step";
import {
  NOINDEX,
  PublicationByline,
  StorefrontFooter,
  fetchCheckoutProduct,
  formatProductPrice,
  isHouseCreator,
  isWorkingTitle,
  priceOf,
} from "../../../src/components/storefront/storefront";
import { ATTRIBUTION_KEYS } from "../../../src/lib/attribution";
import { BUYER_UPDATES_CONSENT_LABEL, buyerDeliveryNotice } from "../../../src/lib/buyer-email";
import { checkoutRailView } from "../../../src/lib/checkout-rails";
import { productPriceUsd } from "../../../src/lib/product-purchasable";
import { paddleOverlayConfig, paddleOverlayUsable } from "../../../src/lib/paddle-overlay-server";
import { GLOBAL, bookingAllowed, checkoutRefundLine, checkoutSellerLine, emailAgainLine, productFormatLabel, resolveBookingSwitches } from "../../../../payments/src/settings_registry";
import { saleSetupGaps } from "../../../../src/use_cases/billing/sale_setup";
import { reportPaymentFault } from "../../../../payments/src/fault_reporter";
import { routedRails } from "../../../../payments/src/checkout_routes";
import { saleBlock } from "../../../../payments/src/sale_block";
import { railProblem, type RailProblem } from "../../api/billing/checkout/bookable-rail";
import { pageRequestHost, sandboxOriginProblem } from "../../api/billing/checkout/sandbox-origin";

/**
 * Checkout page on pay.expanpress.com (ADR 0061). The only origin that starts a
 * payment. It is a real page, not a redirect, because reviewers check the domain
 * they approve. It names the product, the price and the merchant of record, and
 * it links to the legal pages. Below the Merchant of Record disclosure, live
 * products render the single-hop BuyerEmailStep form that opens the Paddle.js
 * overlay on this host (Option A) or POSTs to /api/billing/checkout (303 See
 * Other to the selected payment rail).
 * Attribution parameters are read server-side and passed as initialAttribution
 * so no-JS POST submissions retain attribution.
 *
 * Rendered on the B2B brand (BrandFrame, BrandWordmark, Tailwind), the same as the product page.
 */

export async function generateMetadata({
  params,
}: {
  params: Promise<{ productId: string }>;
}): Promise<Metadata> {
  const { productId } = await params;
  const brand = GLOBAL.storefront.brand_name;
  const found = await fetchCheckoutProduct(productId);
  if (!found) return { title: `Checkout · ${brand}`, robots: NOINDEX };
  const title = `Checkout: ${found.product.title ?? found.product.slug} · ${brand}`;
  return { title, robots: NOINDEX };
}

export default async function CheckoutPage({
  params,
  searchParams,
}: {
  params: Promise<{ productId: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { productId } = await params;
  const found = await fetchCheckoutProduct(productId);
  if (!found) notFound();
  const { creator, product: p, usableRails, activeRailCount, railKind } = found;

  const sp = await searchParams;
  const initialAttribution: Record<string, string> = {};
  for (const key of Object.keys(ATTRIBUTION_KEYS)) {
    const v = sp[key];
    if (typeof v === "string" && v !== "") initialAttribution[key] = v;
  }
  const price = priceOf(p);
  const priceDisplay = formatProductPrice(price, p.currency, "—");
  const live = p.checkout_mode === "live";
  // The one buyer rule (checkoutRailView, shared with the route's rails): the buy form needs at least one usable rail, and the
  // merchant of record (and so the overlay) only with exactly one. No selection logic lives on this page.
  // A sandbox product gets the form only where the route would book it: the same rule (S2, a non-production deployment, I1),
  // which holds on the pay-test deployment alone (ADR 0061 amendment, PR 172).
  // On pay-test the route also refuses any rail whose provider is not in sandbox mode or whose URL is not on that provider's own
  // sandbox host (sandboxOriginProblem). The form counts only the rails that gate would pass, so it never offers a checkout that
  // always answers 403 (cubic P2, PR 174). On any other host the gate passes every rail, as it does in the route.
  // Read only for a product that can book, so a malformed switch value is not reported from a gated product's page (cubic P2, PR 216).
  const bookingSwitches = live || p.checkout_mode === "sandbox" ? resolveBookingSwitches(GLOBAL.payments) : null;
  const sandboxBookable = p.checkout_mode === "sandbox" && bookingSwitches !== null && bookingAllowed("sandbox", bookingSwitches);
  // A live product gets the form only while live booking is on (S3). With it off, the route refuses every live checkout before any
  // rail is read, so a form here would always fail for the buyer (ultrareview finding 1, PR 206). Off is a designed state while
  // provider KYC is pending, so it is not reported; the page shows the same no-form state as a product with no usable rail.
  const liveBookingOff = live && bookingSwitches !== null && !bookingAllowed("live", bookingSwitches);
  // Product-level refusal on pay-test (a live product there): the route answers 403 before any rail is read, so the page
  // offers no form at all. This holds for every mode, not only bookable sandbox products (review F-01, PR 174).
  const h = await headers();
  const host = pageRequestHost(h.get("host"), h.get("x-forwarded-host"));
  let railsForView = usableRails;
  const productOriginProblem = sandboxOriginProblem(host, p.checkout_mode);
  if (productOriginProblem !== null) {
    railsForView = [];
    // The route refuses this product on every request, so the form is suppressed here. A suppressed form that had usable rails would
    // otherwise fail silently for the buyer, so it is reported as the route reports its refusal (PR 178 review). With no usable rail,
    // the no-rail report below already covers it, so it is not reported twice.
    if (usableRails.length > 0) {
      reportPaymentFault(new Error(`checkout page suppressed: ${productOriginProblem} for product '${productId}'`), {
        area: "billing.checkout",
        level: "error",
        tags: { path: productOriginProblem, surface: "checkout_page" },
      });
    }
  } else if (liveBookingOff) {
    railsForView = [];
  } else if (live || sandboxBookable) {
    // The route offers its router only the rails that the routing uses and this rule passes, so the form counts only those.
    const routed = routedRails(usableRails);
    if (usableRails.length > 0 && routed.length === 0) {
      reportPaymentFault(new Error(`checkout page: product '${productId}' has no rail for the providers in the routing`), {
        area: "billing.checkout",
        level: "error",
        tags: { path: "no_routed_rail", surface: "checkout_page" },
      });
    }
    const judged = routed.map((rail) => ({ rail, problem: railProblem(host, p.checkout_mode, rail) }));
    railsForView = judged.filter(({ problem }) => problem === null).map(({ rail }) => rail);
    // The buyer sees only an empty form, or a form without that provider, so the page reports what it left out (cubic P2, PR 178).
    const names = (gate: RailProblem["gate"]) => judged.filter(({ problem }) => problem?.gate === gate).map(({ rail }) => rail.provider);
    if (routed.length > 0 && names("origin").length === routed.length) {
      reportPaymentFault(new Error(`checkout page: every usable rail refused by the sandbox origin gate for product '${productId}'`), {
        area: "billing.checkout",
        level: "error",
        tags: { path: "rails_refused_on_sandbox_origin", surface: "checkout_page" },
      });
    }
    if (names("live_provider").length > 0) {
      reportPaymentFault(new Error(`checkout page: product '${productId}' has rails not ready for live sales (${names("live_provider").join(", ")})`), {
        area: "billing.checkout",
        level: "error",
        tags: { path: "live_provider_not_ready", surface: "checkout_page" },
      });
    }
    if (names("credential").length > 0) {
      reportPaymentFault(new Error(`checkout page: product '${productId}' has rails without credentials for ${p.checkout_mode} sales (${names("credential").join(", ")})`), {
        area: "billing.checkout",
        level: "error",
        tags: { path: "rail_credential_mode_mismatch", surface: "checkout_page" },
      });
    }
  }
  // The route refuses every sale while this site could not book it or send the book, so there is no form either.
  if (checkoutRailView(p, railsForView, sandboxBookable).purchasable) {
    const gaps = await saleSetupGaps();
    if (gaps.length > 0) {
      railsForView = [];
      reportPaymentFault(new Error(`checkout page: no form for product '${productId}', this site cannot book a sale or send a book: ${gaps.join("; ")}`), {
        area: "billing.checkout",
        level: "error",
        tags: { path: "delivery_not_ready", surface: "checkout_page" },
      });
    }
  }
  // The route also refuses a book whose consents, agreement or release file do not stand any more. Asked only for a live book that would get a form.
  // When the question fails, the form stays: the route asks again and decides.
  if (live && checkoutRailView(p, railsForView, sandboxBookable).purchasable) {
    const block = await saleBlock({ id: p.id });
    if (!block.checked || block.reason !== null) {
      reportPaymentFault(
        new Error(block.checked ? `checkout page: no form for product '${productId}', it may not be sold: ${block.reason}` : `checkout page: could not check whether product '${productId}' may be sold: ${block.fault}`),
        { area: "billing.checkout", level: "warning", tags: { path: block.checked ? "sale_blocked" : "sale_block_unchecked", surface: "checkout_page" } },
      );
    }
    if (block.checked && block.reason !== null) railsForView = [];
  }
  const { purchasable, merchantOfRecordProvider: activeProvider } = checkoutRailView(p, railsForView, sandboxBookable);
  const brand = GLOBAL.storefront.brand_name;
  if (usableRails.length === 0) {
    console.error("[checkout] no active enabled rail for product; no provider is named on the page", { productId });
    // No active rail is a designed state (not reported), and so is a switched-off rail. Only an active, enabled rail that is
    // not usable is a revenue outage: report it. Malformed rows are already reported once by the storefront, so skip them here.
    if (activeRailCount > 0 && railKind !== "malformed") {
      Sentry.captureException(new Error("checkout page: configured rails, none usable"), { tags: { surface: "checkout_page", reason: "no_active_rail" } });
    }
  }
  // More than one usable rail: no merchant of record is named and the overlay is skipped, so the buyer gets the POST fallback.
  // Counted on the rails the view uses (railsForView), which on pay-test drops rails the origin gate refuses (cubic P3, PR 174).
  if (railsForView.length > 1) {
    console.warn(
      "[checkout] more than one active rail; no merchant of record is named and the overlay is skipped, buyer gets the POST fallback",
      { productId, activeRailCount: railsForView.length },
    );
  }
  const formatLabel = productFormatLabel(p.release_path);
  const sellerLine = activeProvider ? checkoutSellerLine(activeProvider) : null;
  const overlayCfg = paddleOverlayConfig();
  const hasPaddlePrice = typeof p.paddle_price_id === "string" && p.paddle_price_id.trim() !== "";
  // A purchasable (live and priced) Paddle checkout with a Paddle price: the only case where the overlay is attempted.
  // An unpriced product renders no buy form, so it attempts nothing (shared by the log and paddleClient).
  const paddleOverlayAttempted = purchasable && activeProvider === "paddle" && hasPaddlePrice;
  // A purchasable Paddle rail with no Paddle price: the overlay is not attempted, so the buyer gets the POST fallback. Log it.
  if (purchasable && activeProvider === "paddle" && !hasPaddlePrice) {
    console.error("[checkout] paddle rail has no paddle_price_id; buyer gets the POST fallback", { productId });
  }
  if (paddleOverlayAttempted && !overlayCfg.ok) {
    console.error("[checkout] paddle overlay unavailable; buyer gets the POST fallback", { productId, reason: overlayCfg.reason });
  }
  // The overlay config loads but its Paddle environment does not match this product's checkout mode: the buyer gets the POST fallback.
  if (paddleOverlayAttempted && overlayCfg.ok && !paddleOverlayUsable(overlayCfg.client, p.checkout_mode)) {
    console.error("[checkout] paddle overlay environment does not match checkout mode; buyer gets the POST fallback", { productId, checkoutMode: p.checkout_mode });
  }
  const paddleClient =
    paddleOverlayAttempted &&
    overlayCfg.ok &&
    paddleOverlayUsable(overlayCfg.client, p.checkout_mode)
      ? overlayCfg.client
      : null;

  return (
    <BrandFrame>
      <header className="flex items-center justify-between">
        <BrandWordmark href={GLOBAL.storefront.b2c_landing_url} label={`${brand} home`} />
      </header>

      <main className="glass-card card-shadow mx-auto w-full max-w-xl rounded-[32px] border-[1.5px] border-[#fff2e4] p-6 sm:p-8 flex flex-col gap-5">
        <div className="flex flex-col gap-3">
          <p className="text-[11px] sm:text-xs font-mono font-medium tracking-[0.16em] uppercase text-gray-600">
            {`Secure checkout · ${brand}`}
          </p>
          <h1 className="text-3xl sm:text-4xl font-bold tracking-tight text-gray-900 leading-[1.12]">{p.title ?? p.slug}</h1>
          <PublicationByline creatorHandle={creator.handle} creatorDisplayName={creator.display_name} creatorIsHouse={isHouseCreator(creator)} />
          {isWorkingTitle(p) && (
            <p className="text-xs italic text-gray-600">Product shown under a working title &mdash; final title may change before publication.</p>
          )}
        </div>

        {p.description && <p className="text-base text-gray-700 leading-relaxed">{p.description}</p>}

        <p className="text-2xl font-bold tracking-tight text-gray-900">
          {priceDisplay.formatted}{" "}
          <span className="text-xs font-normal text-gray-600">{`${priceDisplay.currency} · one-time`}</span>
        </p>

        {sellerLine && (
          <p className="text-xs text-gray-600 leading-relaxed">
            {sellerLine}
          </p>
        )}

        {purchasable ? (
          <BuyerEmailStep
            action="/api/billing/checkout"
            productId={p.id}
            railProvider={activeProvider}
            domains={[...GLOBAL.email_address.typo_domains]}
            maxEmailLength={GLOBAL.email_address.max_length}
            deliveryText={[buyerDeliveryNotice(GLOBAL.delivery.buyer_typical_minutes, GLOBAL.delivery.buyer_support_after_hours, GLOBAL.email.support), emailAgainLine(activeProvider)].filter(Boolean).join(" ")}
            updatesConsentText={BUYER_UPDATES_CONSENT_LABEL}
            initialAttribution={initialAttribution}
            paddleClient={paddleClient}
          />
        ) : (
          <p
            className="self-start rounded-full border border-[#dcc7b4] bg-white/60 px-6 py-3.5 text-sm font-semibold text-gray-700"
            aria-disabled="true"
            data-checkout-slot="primary"
            data-checkout-mode={!live ? "gated" : productPriceUsd(p.price_usd) === null ? "unpriced" : "no_rail"}
          >
            Coming soon &mdash; not yet available for purchase
          </p>
        )}

        <p className="text-xs text-gray-600 leading-relaxed">
          {`${formatLabel}. A download link is emailed after purchase and works for ${GLOBAL.delivery.link_ttl_days} days, so save your copy. ${checkoutRefundLine(activeProvider)}`}
        </p>
      </main>

      {/* Buyer legal links always show when storefront.always_show_buyer_legal is enabled (KYC requirement). */}
      <StorefrontFooter showBuyerLegal={GLOBAL.storefront.always_show_buyer_legal || live || purchasable} />
    </BrandFrame>
  );
}
