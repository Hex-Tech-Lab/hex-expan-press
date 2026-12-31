import type { SupabaseClient } from "@supabase/supabase-js";
import { GLOBAL } from "../../../payments/src/settings_registry";

/** A book in the picker. */
export interface BookChoice {
  id: string;
  title: string;
  slug: string;
}

export interface CreatorProductResult<T = Record<string, unknown>> {
  product: T | null;
  error: Error | { message: string } | null;
  /** Set when no single book is named: several books and no choice, or a choice that is not one of this creator's books. */
  choices: BookChoice[] | null;
  /** "?product=<id>" for the links of a creator with several books, otherwise empty. */
  scope: string;
}

/**
 * The book a creator page or action works on (audit D04). Consents cannot be taken back, so a book is never guessed: a creator with
 * one book gets that book, one with several must name it. `wanted` is a product id from the address or the form. It is looked up only
 * among the creator's own books, which row level security selects, so another creator's id reads like an unknown one.
 * The id, title and slug are always read, because the picker shows them: two books may have the same title, never the same slug.
 * An answer with neither rows nor an error is a fault: only an empty list means "no product".
 */
export async function resolveCreatorProduct<T extends { id: string }>(
  supabase: SupabaseClient,
  columns: string,
  wanted?: unknown,
): Promise<CreatorProductResult<T>> {
  const none = { product: null, choices: null, scope: "" };
  const most = GLOBAL.portal.max_products_per_creator;
  const { data, error } = await supabase
    .from("products")
    .select([...new Set(["id", "title", "slug", ...columns.split(",").map((column) => column.trim())])].join(", "))
    .order("created_at", { ascending: true })
    .order("id", { ascending: true })
    .limit(most + 1);

  if (error) return { ...none, error };
  if (!data) return { ...none, error: new Error("products read returned neither rows nor an error") };
  const books = data as unknown as Array<T & BookChoice>;
  if (books.length > most) return { ...none, error: new Error(`the creator has more than ${most} products`) };
  if (books.length === 0) return { ...none, error: null };

  const named = wanted !== undefined && wanted !== null && wanted !== "";
  const product = named ? books.find((book) => book.id === wanted) : books.length === 1 ? books[0] : undefined;
  if (!product) return { ...none, error: null, choices: books.map(({ id, title, slug }) => ({ id, title, slug })) };
  return { product, error: null, choices: null, scope: books.length > 1 ? `?product=${encodeURIComponent(product.id)}` : "" };
}
