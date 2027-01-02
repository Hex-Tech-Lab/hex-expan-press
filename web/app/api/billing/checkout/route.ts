import * as Sentry from "@sentry/nextjs";
import { NextRequest, NextResponse } from "next/server";
import { MatrixRouter } from "../../../../../src/infrastructure/matrix_router/matrix_router";
import { checkoutRoutes, validateRouting } from "../../../../../payments/src/checkout_routes";
import { getSupabaseAdmin } from "../../../../../payments/src/supabase_admin";
import {
  GLOBAL,
  PAYMENT_PROVIDERS,
  absentBookingKey,
  bookingAllowed,
  invalidBookingEnv,
  isEnabledPaymentProvider,
  reportAbsentBookingKey,
  resolveBookingSwitches,
  sandboxRefusalCause,
  supabaseUrlInvalid,
} from "../../../../../payments/src/settings_registry";
import { PAYMENT_ROUTING } from "../../../../../payments/config/routing";
import { deliveryGaps } from "../../../../../payments/src/delivery_gaps";
import { reportPaymentFault } from "../../../../../payments/src/fault_reporter";
import { productPriceUsd } from "../../../../src/lib/product-purchasable";
import { resolveCheckoutRails } from "../../../../src/lib/checkout-rails";
import { verifiedProviderNames } from "../webhook/verifiers";
import { normalizeSha256, strictActiveConsentKinds, strictChainHead } from "../../../../src/lib/consent-chain";
import { guidSchema, productRefSchema } from "../../../../src/lib/zod-rules";
import { MatrixRouterUnavailableError } from "../../../../../src/infrastructure/matrix_router/matrix_router_errors";
import { buyerRead } from "../../../../src/lib/buyer-read";
import { brandedForBuyer, settleCheckout } from "./buyer-error-page";
import { carryConsent, refuseUncarriedConsent, type ConsentCarryInput } from "./consent-carry";
import { refuseUnresolvedSplit } from "./split-gate";
import {
  buildAttributionRef,
  buildCheckoutRedirectUrl,
  buyerCountryError,
  checkoutUrlProblem,
  creatorHandleOf,
  thanksUrlOf,
  isHouseProduct,
  jsonError,
  noActiveRailResponse,
  parseBuyerQuery,
  parsePostBody,
  productNotFound,
  refuseProductRef,
  resolvePaddleOverlay,
  retryAfterUnavailable,
  transientLookupUnavailable,
  wantsCheckoutOverlayJson,
  type CheckoutRail,
  type ParsedCheckoutRequest,
  type ProductLookup,
  type ProductRow,
} from "./checkout-helpers";
import { railProblem, refuseRail } from "./bookable-rail";
import { SANDBOX_CHECKOUT_HOST, checkoutRequestHost, sandboxOriginProblem, sandboxOriginRefusal } from "./sandbox-origin";

export const runtime = "nodejs";

type SupabaseAdmin = NonNullable<Awaited<ReturnType<typeof getSupabaseAdmin>>>;

const PRODUCT_COLUMNS = "id, store_product_id, creator_id, release_sha256, checkout_mode, paddle_price_id, price_usd";
const GATE_CONSENT_KINDS = ["C1_data_accuracy", "C2_release_approval", "C3_revenue_split"] as const;
const CONSENT_VERIFICATION_FAILED = "Checkout consent verification failed";
// Fault reporter area for every checkout refusal reported through reportPaymentFault. A label, not a tunable value.
const CHECKOUT_AREA = "billing.checkout";

/** A failed product lookup is a transient database read: 503 with Retry-After, reported to Sentry, no order or provider label written. */
function lookupFailed(product: string, message: string): ProductLookup {
  console.warn(`[billing/checkout] product lookup warning for '${product}': ${message}`);
  // A failed product lookup on a revenue path is an incident: report it.
  Sentry.captureException(new Error(`checkout: product lookup failed: ${message}`), { tags: { surface: "checkout_route", reason: "product_lookup_failed" } });
  return { response: transientLookupUnavailable() };
}

async function lookupProduct(supabase: SupabaseAdmin, product: string): Promise<ProductLookup> {
  if (guidSchema.safeParse(product).success) {
    const { data, error } = await buyerRead(
      supabase.from("products").select(`${PRODUCT_COLUMNS}, creators(handle, is_house)`).eq("id", product),
    ).maybeSingle();
    if (error) return lookupFailed(product, error.message);
    return data ? { product: data as ProductRow } : productNotFound(product);
  }

  if (product.includes("/")) {
    const [handle, slug] = product.split("/");
    const { data, error } = await buyerRead(
      supabase.from("products").select(`${PRODUCT_COLUMNS}, creators!inner(handle, is_house)`).eq("slug", slug).eq("creators.handle", handle),
    ).maybeSingle();
    if (error) return lookupFailed(product, error.message);
    return data ? { product: data as ProductRow } : productNotFound(product);
  }

  const { data: matches, error } = await buyerRead(supabase.from("products").select("id").eq("slug", product).limit(2));
  if (error) return lookupFailed(product, error.message);
  const count = (matches ?? []).length;
  if (count > 1) {
    return refuseProductRef(product, 409, "Product slug is shared by more than one creator. Use <handle>/<product_slug>.", "product_slug_ambiguous");
  }
  if (count === 1) {
    return refuseProductRef(product, 400, "A product slug alone does not identify a product. Use <handle>/<product_slug> or the product id.", "product_ref_requires_handle");
  }
  return productNotFound(product);
}

/**
 * Creator gate. C1, C2 and C3 must each have exactly one active head, the C2 head must approve the product's release hash,
 * and C3 must rest on a live envelope.
 * Returns the refusal, or null when checkout may continue. Errors inside propagate to handleCheckout's fail-closed catch.
 */
async function checkCreatorConsents(
  supabase: SupabaseAdmin,
  product: string,
  resolvedProduct: ProductRow,
  ownerId: string,
): Promise<NextResponse | null> {
  const { data: consentRows, error: consentErr, count: consentCount } = await buyerRead(
    supabase
      .from("consents")
      .select("id, kind, decision, product_id, supersedes, supersedes_ids, document_sha256", { count: "exact" })
      .eq("creator_id", ownerId)
      .in("kind", GATE_CONSENT_KINDS),
  );

  if (consentErr) {
    console.error(`[billing/checkout] failed to query consents for '${product}': ${consentErr.message}`);
    // A 500 on a revenue path is an incident: report it so it shows in Sentry, not only in the console.
    Sentry.captureException(new Error(`checkout: consents query failed: ${consentErr.message}`), { tags: { surface: "checkout_route", reason: "consents_query_failed" } });
    return jsonError(500, CONSENT_VERIFICATION_FAILED);
  }
  if (typeof consentCount !== "number" || consentCount !== (consentRows ?? []).length) {
    console.error(`[billing/checkout] incomplete consent history for '${product}': got ${(consentRows ?? []).length} of ${consentCount ?? "unknown"}`);
    // A consent-count mismatch is a data-integrity signal on a revenue path: report it.
    Sentry.captureException(new Error(`checkout: incomplete consent history for '${product}'`), { tags: { surface: "checkout_route", reason: "consent_history_incomplete" } });
    return jsonError(500, CONSENT_VERIFICATION_FAILED);
  }

  const rows = consentRows ?? [];
  const active = strictActiveConsentKinds(rows, resolvedProduct.id);
  const hasC1 = active.has("C1_data_accuracy");
  const hasC2 = active.has("C2_release_approval");
  const hasC3 = active.has("C3_revenue_split");

  if (!hasC1 || !hasC2 || !hasC3) {
    console.error(`[billing/checkout] missing active consents for '${product}': C1=${hasC1}, C2=${hasC2}, C3=${hasC3}`);
    // A refused buyer on a creator product: reported at warning level, so the 403 is never silent.
    reportPaymentFault(new Error(`checkout refused: product '${product}' is missing an active creator consent (C1=${hasC1}, C2=${hasC2}, C3=${hasC3})`), {
      area: CHECKOUT_AREA,
      level: "warning",
      tags: { path: "consents_not_active" },
    });
    return jsonError(403, "Checkout forbidden: required creator consents are not active");
  }

  const releaseSha = normalizeSha256(resolvedProduct.release_sha256);
  const c2Head = strictChainHead(rows, resolvedProduct.id, "C2_release_approval");
  const approvedSha = normalizeSha256(c2Head?.document_sha256);
  if (!releaseSha || !approvedSha || approvedSha !== releaseSha) {
    console.error(`[billing/checkout] release hash mismatch for '${product}': release=${releaseSha ?? "invalid"} approved=${approvedSha ?? "invalid"}`);
    reportPaymentFault(new Error(`checkout refused: product '${product}' release hash does not match the active C2 approval`), {
      area: CHECKOUT_AREA,
      level: "warning",
      tags: { path: "release_hash_mismatch" },
    });
    return jsonError(403, "Checkout forbidden: release hash mismatch");
  }

  // The revenue agreement must rest on a live envelope (migration 20261224210000). The rule lives in SQL; anything but "accepted" refuses.
  const { data: agreement, error: agreementErr } = await buyerRead(
    supabase.rpc("revenue_agreement_state", { p_creator_id: ownerId, p_product_id: resolvedProduct.id }),
  );
  if (agreementErr) {
    console.error(`[billing/checkout] failed to check the revenue agreement for '${product}': ${agreementErr.message}`);
    Sentry.captureException(new Error(`checkout: revenue agreement check failed: ${agreementErr.message}`), { tags: { surface: "checkout_route", reason: "agreement_check_failed" } });
    return jsonError(500, CONSENT_VERIFICATION_FAILED);
  }
  if (agreement !== "accepted") {
    reportPaymentFault(new Error(`checkout refused: product '${product}': ${String(agreement)}`), {
      area: CHECKOUT_AREA,
      level: "warning",
      tags: { path: "agreement_not_live" },
    });
    return jsonError(403, "Checkout forbidden: required creator consents are not active");
  }
  return null;
}

/**
 * House gate (founder decision, 2026-11-19). A house title has no creator consents to check. Its release file must still match
 * the digest the operator pinned in house_release_pins (the sha256 of the stored object). Returns the refusal, or null.
 */
async function checkHousePin(supabase: SupabaseAdmin, product: string, resolvedProduct: ProductRow): Promise<NextResponse | null> {
  const releaseSha = normalizeSha256(resolvedProduct.release_sha256);
  const { data: pinRow, error: pinErr } = await buyerRead(
    supabase.from("house_release_pins").select("sha256").eq("product_id", resolvedProduct.id),
  ).maybeSingle();
  if (pinErr) {
    console.error(`[billing/checkout] failed to read the house release pin for '${product}': ${pinErr.message}`);
    // A failed house-pin read is a database outage on a revenue path: report it.
    Sentry.captureException(new Error(`checkout: house pin read failed: ${pinErr.message}`), { tags: { surface: "checkout_route", reason: "house_pin_read_failed" } });
    return jsonError(500, CONSENT_VERIFICATION_FAILED);
  }
  const pinnedSha = normalizeSha256((pinRow as { sha256?: unknown } | null)?.sha256);
  if (!releaseSha || !pinnedSha || pinnedSha !== releaseSha) {
    console.error(`[billing/checkout] house release hash mismatch for '${product}': release=${releaseSha ?? "invalid"} pinned=${pinnedSha ?? "none"}`);
    reportPaymentFault(new Error(`checkout refused: house product '${product}' release hash does not match its pinned digest`), {
      area: CHECKOUT_AREA,
      level: "warning",
      tags: { path: "house_release_hash_mismatch" },
    });
    return jsonError(403, "Checkout forbidden: release hash mismatch");
  }
  return null;
}

async function handleCheckout(
  request: NextRequest,
  parsed: ParsedCheckoutRequest,
  redirectStatus: 302 | 303,
  // A HEAD probe carries the query's buyer but follows no redirect, so it creates nothing at a provider (no Whop configuration).
  // It therefore answers 302 for a consented Whop checkout even when the GET would answer 503 because Whop could not create the
  // configuration: HEAD mirrors GET on every check this route makes itself, but not on the provider call it skips.
  probe = false,
): Promise<NextResponse> {
  // Reporting policy for refusals (CLAUDE rule 11: nothing fails silently). The consent, launch, price and rail gates are reported
  // to Sentry, and so is a product reference that names no single product (refuseProductRef). The geo 403 (country_not_supported)
  // and the malformed 400s are client errors and are not reported.
  const geoErr = buyerCountryError(request);
  if (geoErr) return geoErr;

  const { product, buyer, getAttr, expectedRail } = parsed;
  if (!product) return jsonError(400, "Missing product parameter in URL");

  if (!productRefSchema.safeParse(product).success) {
    return jsonError(400, "Invalid product parameter in URL");
  }

  if (!buyer.ok) return jsonError(400, buyer.error, buyer.code);

  let dbRails: CheckoutRail[] = [];
  let resolvedProduct: ProductRow;
  try {
    const supabase = await getSupabaseAdmin();
    if (!supabase) {
      console.error("[billing/checkout] Supabase admin client unavailable — consent gate cannot run, failing closed");
      // A missing service-role client on the revenue path is a deploy misconfiguration: report it.
      Sentry.captureException(new Error("checkout: admin client unavailable"), { tags: { surface: "checkout_route", reason: "admin_client_unavailable" } });
      return jsonError(500, CONSENT_VERIFICATION_FAILED);
    }

    const lookup = await lookupProduct(supabase, product);
    if ("response" in lookup) return lookup.response;
    resolvedProduct = lookup.product;
    const originProblem = sandboxOriginProblem(checkoutRequestHost(request), resolvedProduct.checkout_mode);
    if (originProblem) return sandboxOriginRefusal(product, originProblem);

    const mode = resolvedProduct.checkout_mode;
    // The switches are resolved once per request and reused for the refusal's cause, because resolving them reports an invalid
    // switch value: a second read would send that event twice (cubic P2, PR 171).
    const switches = mode === "live" || mode === "sandbox" ? resolveBookingSwitches(GLOBAL.payments) : null;
    const bookable = switches !== null && bookingAllowed(mode, switches);
    if (!bookable) {
      // A live or sandbox product refused by its switch is a fault to report (its switch is off); a gated product is simply not launched.
      if (mode === "live" || mode === "sandbox") {
        // One Sentry event for this refusal: the absent key (error, naming it) when the switch key is absent from the settings source,
        // an invalid SUPABASE_URL (error, naming it) for a sandbox product, otherwise the switch-off warning. bookingAllowed and
        // sandboxRefusalCause (settings_registry.ts) send nothing of their own, but resolveBookingSwitches reports an invalid switch value
        // where it reads it (booking_env_invalid), so that report is then the one event.
        const absentKey = absentBookingKey(mode, GLOBAL.payments);
        if (invalidBookingEnv(mode) !== null) {
          // Already reported by resolveBookingSwitches; nothing more to send.
        } else if (absentKey) {
          reportAbsentBookingKey(absentKey);
        } else if (mode === "sandbox" && supabaseUrlInvalid()) {
          reportPaymentFault(new Error(`checkout refused: product '${product}' is sandbox and SUPABASE_URL is not a valid URL, so the sandbox database check (I1) refuses`), {
            area: CHECKOUT_AREA,
            level: "error",
            tags: { path: "supabase_url_invalid" },
          });
        } else {
          // Name the condition that refused (cubic P2, PR 170): S3 off for live; for sandbox, S2 off, no sandbox database ref, the
          // production database ref, or an I1 mismatch, so an operator is pointed at the right fix.
          const path = mode === "live" ? "live_booking_off" : (sandboxRefusalCause(switches ?? undefined) ?? "sandbox_booking_off");
          const reason: Record<string, string> = {
            live_booking_off: "its live booking switch (S3) is off",
            sandbox_booking_off: "its sandbox booking switch (S2) is off",
            sandbox_database_unset: "no sandbox database ref is registered, so the sandbox database check (I1) refuses",
            sandbox_database_production: "the sandbox database ref names the production database, which sandbox never uses (I1)",
            sandbox_database_mismatch: "SUPABASE_URL is not the registered sandbox database (I1)",
          };
          reportPaymentFault(new Error(`checkout refused: product '${product}' is checkout_mode=${mode} and ${reason[path]}`), {
            area: CHECKOUT_AREA,
            level: "warning",
            tags: { path },
          });
        }
      } else {
        // A gated product refused as not launched is a refused buyer too: reported at warning level, so the 403 is never silent.
        reportPaymentFault(new Error(`checkout refused: product '${product}' is not launched (checkout_mode=${mode ?? "null"})`), {
          area: CHECKOUT_AREA,
          level: "warning",
          tags: { path: "not_launched", checkout_mode: String(mode ?? "null") },
        });
      }
      return jsonError(403, "Checkout forbidden: product is not launched");
    }

    // Fail closed on a null price before any consent or rail work: an unpriced product is not for sale (409 Conflict).
    if (productPriceUsd(resolvedProduct.price_usd) === null) {
      reportPaymentFault(new Error(`checkout refused: product '${product}' has no usable price (null, blank or non-numeric)`), {
        area: CHECKOUT_AREA,
        level: "warning",
        tags: { path: "product_unpriced" },
      });
      return jsonError(409, "Product has no price and is not available for purchase", "product_unpriced");
    }

    const ownerId = resolvedProduct.creator_id;
    if (!ownerId) {
      console.error(`[billing/checkout] product owner unresolvable for '${product}' — failing closed`);
      // A product with no owner is a data-integrity fault on a revenue path: report it.
      Sentry.captureException(new Error("checkout: product owner unresolvable"), { tags: { surface: "checkout_route", reason: "owner_unresolvable" } });
      return jsonError(500, CONSENT_VERIFICATION_FAILED);
    }

    const refusal = isHouseProduct(resolvedProduct)
      ? await checkHousePin(supabase, product, resolvedProduct)
      : await checkCreatorConsents(supabase, product, resolvedProduct, ownerId);
    if (refusal) return refusal;

    const { data: railRows, error: railErr } = await buyerRead(
      supabase
        .from("product_rails")
        .select("provider, weight, checkout_url, active")
        .eq("product_id", resolvedProduct.id)
        .order("weight", { ascending: false }),
    );
    if (railErr) {
      console.error(`[billing/checkout] rails query failed for '${product}': ${railErr.message}`);
      // A rails-table outage on a paid product is a transient database read: report it, and answer 503 with Retry-After.
      Sentry.captureException(new Error(`checkout: rails query failed: ${railErr.message}`), { tags: { surface: "checkout_route", reason: "rails_query_failed" } });
      return transientLookupUnavailable();
    }
    // Shared resolver (web/src/lib/checkout-rails.ts): the same verified-provider filter the checkout page counts with.
    const resolution = resolveCheckoutRails(railRows, {
      isEnabledProvider: isEnabledPaymentProvider,
      verifiedProviders: verifiedProviderNames(),
      checkoutMode: resolvedProduct.checkout_mode,
      checkoutUrlProblem: checkoutUrlProblem,
    });
    // On pay-test a rail whose checkout_url fails the sandbox URL test is a live URL on the sandbox origin: answer the same
    // specific 403 the later rail-host gate gives, not the generic 500 for a malformed rail (cubic, PR 174).
    // The product's own mode was already checked against this origin above, so only the URL is left to name.
    if (resolution.kind === "malformed" && resolution.reason === "invalid_checkout_url" && checkoutRequestHost(request) === SANDBOX_CHECKOUT_HOST) {
      return sandboxOriginRefusal(product, "live_checkout_url_on_sandbox_origin");
    }
    if (resolution.kind === "malformed") {
      const detail =
        resolution.reason === "non_object_row"
          ? "has a malformed product_rails row"
          : resolution.reason === "invalid_checkout_url"
            ? "has a usable rail with an invalid checkout_url"
            : resolution.reason === "invalid_weight"
              ? "has an active rail with a weight that is not greater than 0"
              : "has an active rail with a missing provider or non-string checkout_url";
      console.error(`[billing/checkout] product '${product}' ${detail} — failing closed`);
      // A 500 is an incident on a revenue path: report it, like the other failure branches of this handler.
      Sentry.captureException(new Error(`checkout: malformed product_rails (${resolution.reason})`), { tags: { surface: "checkout_route", reason: resolution.reason } });
      return jsonError(500, "Checkout is not configured");
    }
    dbRails = resolution.usable;
    const activeRailCount = resolution.activeCount;

    if (dbRails.length === 0) {
      console.error(`[billing/checkout] product '${product}' has ${activeRailCount} active enabled rail(s) and none usable — refusing checkout`);
      // Each cause has its own tag so it can be filtered or alerted on separately. A 503 with no report is not allowed.
      if (!Object.keys(PAYMENT_PROVIDERS).some((p) => isEnabledPaymentProvider(p))) {
        // Every provider switched off is a total outage.
        Sentry.captureException(new Error("checkout: no payment provider is enabled"), { tags: { surface: "checkout_route", reason: "no_provider_enabled" } });
      } else if (activeRailCount > 0) {
        Sentry.captureException(new Error("checkout: active enabled rails, none usable"), { tags: { surface: "checkout_route", reason: "no_active_rail" } });
      } else {
        // A provider is enabled, but this product has no active usable rail (no rail rows, or every rail switched off).
        Sentry.captureException(new Error("checkout: no usable rail for the product while a provider is enabled"), { tags: { surface: "checkout_route", reason: "no_rail_for_product" } });
      }
      return noActiveRailResponse();
    }
    // The book could be sold. Without these settings the paid sale could not be booked or the book not sent, so no provider is called.
    const gaps = deliveryGaps();
    if (gaps.length > 0) {
      reportPaymentFault(new Error(`checkout refused: this site cannot book a sale or send a book: ${gaps.join("; ")}`), {
        area: CHECKOUT_AREA,
        level: "error",
        tags: { path: "delivery_not_ready" },
      });
      return transientLookupUnavailable();
    }
  } catch (err) {
    // A thrown value need not be an Error (a thrown null would make (err as Error).message throw here and skip the report).
    console.error(`[billing/checkout] consent verification exception for '${product}': ${err instanceof Error ? err.message : String(err)}`);
    // A 500 here is an incident, so it is reported under the checkout_gate_unexpected tag.
    Sentry.captureException(err, { tags: { surface: "checkout_route", reason: "checkout_gate_unexpected" } });
    return jsonError(500, CONSENT_VERIFICATION_FAILED);
  }

  const rails: CheckoutRail[] = dbRails;

  for (const rail of rails) {
    rail.checkout_url = rail.checkout_url.trim();
    const problem = checkoutUrlProblem(rail.checkout_url, resolvedProduct.checkout_mode);
    if (problem) {
      console.error(`[billing/checkout] rejected checkout_url for '${product}' (${rail.provider}): ${problem}`);
      // A configured rail with an unusable checkout URL is a misconfiguration on a revenue path: report it.
      Sentry.captureException(new Error(`checkout: rejected checkout_url (${problem})`), { tags: { surface: "checkout_route", reason: "checkout_url_rejected" } });
      return jsonError(500, "Checkout is not configured");
    }
  }

  const attribution = buildAttributionRef(getAttr);
  const creatorHandle = creatorHandleOf(resolvedProduct, product);

  // Routing comes from the tracked config (payments/config/routing.ts), never from database weights. A broken config is a
  // misconfiguration on a revenue path: answer 503 and report it. Only the routes it allows can take a buyer.
  const routingErrors = validateRouting();
  if (routingErrors.length > 0) {
    console.error(`[billing/checkout] payment routing config is invalid (${routingErrors.join(", ")}) — answering 503 routing_config_invalid`);
    Sentry.captureException(new Error(`checkout: payment routing config invalid (${routingErrors.join(",")})`), { tags: { surface: "checkout_route", reason: "routing_config_invalid" } });
    return retryAfterUnavailable(
      "Checkout is temporarily unavailable. Please try again shortly.",
      "routing_config_invalid",
      GLOBAL.payments.checkout_no_rail_retry_after_seconds,
    );
  }
  const routes = checkoutRoutes(rails);
  if (routes.length === 0) {
    // No configured route has a rail for this product (the routed primary in single mode, or every routed provider in the other modes). The product is not sellable until one exists.
    console.error(`[billing/checkout] product '${product}' has no rail for the routed primary provider — refusing checkout`);
    Sentry.captureException(new Error("checkout: no rail for the routed primary provider"), {
      tags: { surface: "checkout_route", reason: "no_routed_rail", routing_mode: PAYMENT_ROUTING.mode },
    });
    return noActiveRailResponse();
  }

  // Only a rail that can book this sale is offered to the router. The checkout page uses the same rule (railProblem), so it shows the
  // provider that is charged. Each rail left out is reported, also when another one takes the sale.
  const judged = routes.flatMap((route) =>
    rails.filter((rail) => rail.provider === route.provider)
      .map((rail) => ({ rail, problem: railProblem(checkoutRequestHost(request), resolvedProduct.checkout_mode, rail) })));
  const refusals = judged.flatMap(({ rail, problem }) => (problem ? [refuseRail(product, resolvedProduct.checkout_mode, rail.provider, problem)] : []));
  const bookable = judged.filter(({ problem }) => problem === null).map(({ rail }) => rail);
  // With none left, the buyer always gets the answer of the first provider in the routing, whichever one the breaker would have picked.
  if (bookable.length === 0) return refusals.at(0) ?? noActiveRailResponse();
  const bookableRoutes = routes.filter((route) => bookable.some((rail) => rail.provider === route.provider));

  let selectedRail: CheckoutRail | undefined;
  try {
    const providerName = await MatrixRouter.getNextProvider("payments", resolvedProduct.id, bookableRoutes);
    selectedRail = bookable.find((r) => r.provider === providerName);
    if (!selectedRail?.checkout_url) {
      // The router named a rail that is not among the usable rails (or it has no checkout URL). Fail closed with a
      // retryable 503 and the registry Retry-After, and never send the buyer to another provider.
      console.error(`[billing/checkout] selected rail '${providerName}' is missing or has no checkout_url — answering 503 rail_misconfigured`);
      Sentry.captureException(new Error(`checkout: selected rail missing or has no checkout_url (${providerName})`), { tags: { surface: "checkout_route", reason: "rail_misconfigured" } });
      return retryAfterUnavailable(
        "Checkout is temporarily unavailable. Please try again shortly.",
        "rail_misconfigured",
        GLOBAL.payments.checkout_no_rail_retry_after_seconds,
      );
    }
  } catch (err) {
    // Only the known router outage (every rail marked down by the breaker) is a 503. Anything else is a bug or an
    // unexpected failure: log it with its stack and answer 500. Never fall back to the highest-weight rail.
    if (err instanceof MatrixRouterUnavailableError) {
      console.error(`[billing/checkout] every rail is marked down for '${product}' — answering 503`);
      // Every rail is down on a revenue path: report it, so it pages through Sentry as well as the console.
      Sentry.captureException(err, { tags: { surface: "checkout_route", reason: "rails_unavailable" } });
      return retryAfterUnavailable(
        "Checkout is temporarily unavailable. No payment rail is accepting orders.",
        "rails_unavailable",
        GLOBAL.payments.checkout_router_error_retry_after_seconds,
      );
    }
    // A rejection can be any value (including null or undefined), so read .stack only from a real Error.
    const detail = err instanceof Error ? (err.stack ?? err.message) : String(err);
    console.error(`[billing/checkout] MatrixRouter unexpected failure for '${product}': ${detail} — answering 500, no default provider`);
    Sentry.captureException(err, { tags: { surface: "checkout_route", reason: "router_unexpected_error" } });
    return jsonError(500, "Checkout failed unexpectedly", "router_unexpected_error");
  }

  // The label the buyer saw must be the rail that is charged. A rail set that changed since the page rendered (a rail added,
  // switched off, or re-weighted) makes the router pick another provider: refuse before any order or provider label.
  if (expectedRail && selectedRail.provider !== expectedRail) {
    // The label is buyer-supplied: JSON-encode it (escapes CR/LF and control characters), escape the line separators U+2028 and
    // U+2029 (JSON leaves them raw), then cut the ENCODED text, so the logged length never exceeds rail_label_log_max_chars.
    const shownRail = JSON.stringify(expectedRail)
      .replace(/[\u2028\u2029]/g, (char) => (char === "\u2028" ? "\\u2028" : "\\u2029"))
      .slice(0, GLOBAL.payments.rail_label_log_max_chars);
    console.error(`[billing/checkout] rail changed for '${product}': page showed ${shownRail}, router selected '${selectedRail.provider}' — answering 409 rail_changed`);
    // The Sentry message carries no free-text buyer input: the product reference has passed productRefSchema, and the page's rail label stays in the console line only.
    reportPaymentFault(new Error(`checkout refused: product '${product}' rail changed since the page rendered (router selected '${selectedRail.provider}')`), {
      area: CHECKOUT_AREA,
      level: "warning",
      tags: { path: "rail_changed" },
    });
    return jsonError(409, "The payment provider for this product has changed. Reload the page and try again.", "rail_changed");
  }

  const redirectUrl = buildCheckoutRedirectUrl(selectedRail, resolvedProduct, creatorHandle, attribution, buyer.value);
  const overlayRequested = redirectStatus === 303 && wantsCheckoutOverlayJson(request);
  const overlayPayload = overlayRequested
    ? resolvePaddleOverlay(selectedRail, resolvedProduct, creatorHandle, attribution, buyer.value)
    : null;
  // F-1 (PR 171 review): a consent the buyer gave reaches the provider (overlay custom_data, link metadata, or a Whop checkout
  // configuration), or the checkout is refused here, before any redirect. It is never dropped on the way to the sale.
  const consentInput: ConsentCarryInput = {
    rail: selectedRail,
    productId: resolvedProduct.id,
    returnUrl: thanksUrlOf(creatorHandle),
    redirectUrl,
    overlayCarries: overlayPayload !== null,
    consent: buyer.value.consent,
    // Our own form always sends the address. A bare request without one is no buyer yet, and must not make checkouts at Whop.
    attribution: buyer.value.email === undefined ? "direct" : attribution,
    probe,
  };
  const uncarried = refuseUncarriedConsent(consentInput);
  if (uncarried) return uncarried;
  // Last check of our own, before anything reaches a provider: no split in force means the paid sale could never be booked.
  const splitRefusal = await refuseUnresolvedSplit(resolvedProduct, product);
  if (splitRefusal) return splitRefusal;
  const carried = await carryConsent(consentInput);
  if (!carried.ok) return carried.response;
  if (overlayRequested) {
    const body = overlayPayload
      ? { ok: true, kind: "paddle_overlay" as const, payload: overlayPayload }
      : { ok: true, kind: "redirect" as const, redirectUrl: carried.redirectUrl };
    const res = NextResponse.json(body, { status: 200 });
    res.headers.set("Cache-Control", "no-store");
    return res;
  }
  const res = NextResponse.redirect(carried.redirectUrl, redirectStatus);
  res.headers.set("Cache-Control", "no-store");
  return res;
}

function getCheckout(request: NextRequest, probe: boolean): Promise<NextResponse> {
  const sp = request.nextUrl.searchParams;
  return handleCheckout(
    request,
    {
      product: sp.get("product") ?? "",
      buyer: parseBuyerQuery(sp),
      getAttr: (p) => sp.get(p),
      expectedRail: sp.get("rail")?.trim() || null,
    },
    302,
    probe,
  );
}

// Next passes a context object as the second argument, so GET takes only the request.
// A browser navigation or form post (Accept: text/html) gets the branded page for any error, never raw JSON (audit H2).
// An unexpected rejection becomes a reported JSON 500 first, so it is branded too.
export async function GET(request: NextRequest): Promise<NextResponse> {
  const sp = request.nextUrl.searchParams;
  const res = await settleCheckout(() => getCheckout(request, false), CHECKOUT_AREA);
  return brandedForBuyer(request, res, sp.get("product"), { src: sp.get("src"), dub_id: sp.get("dub_id") });
}

export async function POST(request: NextRequest): Promise<NextResponse> {
  // Country-blocked and malformed posts carry no usable product here: the proxy already answers a blocked browser with the
  // branded 403, and an unparsed body has no product to link back to, so both get the catalog link.
  const geoErr = buyerCountryError(request);
  if (geoErr) return brandedForBuyer(request, geoErr);
  let product: string | null = null;
  let attribution: { src: string | null; dub_id: string | null } | undefined;
  const res = await settleCheckout(async () => {
    const parsed = await parsePostBody(request);
    if (!parsed.ok) return parsed.response;
    product = parsed.value.product;
    attribution = { src: parsed.value.getAttr("src"), dub_id: parsed.value.getAttr("dub_id") };
    return handleCheckout(request, parsed.value, 303);
  }, CHECKOUT_AREA);
  return brandedForBuyer(request, res, product, attribution);
}

export async function HEAD(request: NextRequest): Promise<NextResponse> {
  const res = await getCheckout(request, true);
  return new NextResponse(null, { status: res.status, headers: res.headers });
}
