import type { SupabaseClient } from "@supabase/supabase-js";
import { maxProductsPerCreator } from "../../../payments/src/settings_registry";
import { guidSchema, productSlugSchema } from "./zod-rules";

/**
 * Explicit product selection for the creator portal (audit C-01, ADR 0065).
 *
 * The portal used to bind every surface to a creator's FIRST product. Consents are
 * append-only, so a consent signed against the wrong book cannot be removed. Now:
 *
 *   - The candidate list is the caller's own products, read under the caller's RLS
 *     identity (`products_read`: creator_id in my_creator_ids()). The write path
 *     re-checks the same membership (submit_consent raises "product not found or
 *     not authorized" for a product outside the caller's creators).
 *   - A `product` selector (the product id, or a slug unique within that list) is
 *     matched only inside that list. A product that is not the caller's is "not_found",
 *     exactly like a missing one.
 *   - With no selector: a creator with one product keeps today's behaviour (that book);
 *     a creator with several gets "choose" and must pick. There is no silent first-product default.
 */

const BASE_COLUMNS = ["id", "slug", "title"] as const;

export interface CreatorProductRef {
  id: string;
  slug: string;
  title: string;
}

export type CreatorProductSelection<T extends CreatorProductRef = CreatorProductRef> =
  /** One product is bound. `several` is true when the creator has more than one book (so links must carry the choice). */
  | { kind: "selected"; product: T; several: boolean }
  /** The creator has no product yet. */
  | { kind: "none" }
  /** Several products and no selector: nothing is bound; render the picker. */
  | { kind: "choose"; products: CreatorProductRef[] }
  /** A selector was given but matches none of the caller's products (or matches two by slug). Nothing is bound. */
  | { kind: "not_found"; products: CreatorProductRef[] }
  /** The product list could not be read, or the creator is above the registry cap. Fail closed. */
  | { kind: "error"; error: { message: string } };

function asError(e: unknown): { message: string } {
  const msg = (e as { message?: unknown } | null)?.message;
  return { message: typeof msg === "string" ? msg : String(e) };
}

function selectColumns(columns: string): string {
  const extra = columns.split(",").map((c) => c.trim()).filter(Boolean);
  return [...new Set<string>([...BASE_COLUMNS, ...extra])].join(", ");
}

function toRef(p: CreatorProductRef): CreatorProductRef {
  return { id: p.id, slug: p.slug, title: p.title };
}

/** The caller's products, oldest first (created_at, id), capped by the registry. */
async function listCreatorProducts<T extends CreatorProductRef>(
  supabase: SupabaseClient,
  columns: string,
): Promise<{ products: T[]; error: { message: string } | null }> {
  const cap = maxProductsPerCreator();
  const { data, error } = await supabase
    .from("products")
    .select(selectColumns(columns))
    .order("created_at", { ascending: true })
    .order("id", { ascending: true })
    .limit(cap + 1);
  if (error) return { products: [], error: asError(error) };
  const rows = (data ?? []) as T[];
  if (rows.length > cap) return { products: [], error: { message: `creator has more than ${cap} products` } };
  return { products: rows, error: null };
}

/** Match a `product` selector inside the caller's list: a guid is the product id; a slug must be unique in that list. */
function findProduct<T extends CreatorProductRef>(products: T[], wanted: string): T | null {
  if (guidSchema.safeParse(wanted).success) {
    const id = wanted.toLowerCase();
    return products.find((p) => p.id.toLowerCase() === id) ?? null;
  }
  if (productSlugSchema.safeParse(wanted).success) {
    const hits = products.filter((p) => p.slug === wanted);
    return hits.length === 1 ? hits[0] : null;
  }
  return null;
}

/**
 * Resolve which product a portal surface acts on. `columns` is the caller's column list
 * (id, slug and title are always included so a picker can list the books).
 */
export async function selectCreatorProduct<T extends CreatorProductRef = CreatorProductRef>(
  supabase: SupabaseClient,
  columns: string,
  selector: string | null | undefined,
): Promise<CreatorProductSelection<T>> {
  const listed = await listCreatorProducts<T>(supabase, columns);
  if (listed.error) return { kind: "error", error: listed.error };
  const products = listed.products;

  const wanted = typeof selector === "string" ? selector.trim() : "";
  if (wanted === "") {
    if (products.length === 0) return { kind: "none" };
    if (products.length === 1) return { kind: "selected", product: products[0], several: false };
    return { kind: "choose", products: products.map(toRef) };
  }

  const match = findProduct(products, wanted);
  if (!match) return { kind: "not_found", products: products.map(toRef) };
  return { kind: "selected", product: match, several: products.length > 1 };
}

/**
 * Query string that keeps a multi-book creator on the book they chose. Empty for a
 * single-book creator, so single-book URLs do not change.
 */
export function productScopeQuery(selection: CreatorProductSelection): string {
  return selection.kind === "selected" && selection.several
    ? `?product=${encodeURIComponent(selection.product.id)}`
    : "";
}
