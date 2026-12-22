import "server-only";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";

/**
 * Checkout's database client (ADR-0079). It holds the publishable key, never the secret key, so a deployment that only sells
 * (pay., pay-test.) needs no service-role credential. Row security keeps every table closed to it: checkout reads through
 * public.checkout_snapshot, the one function granted to anon. Null when either variable is unset, and the caller fails closed.
 */
export function checkoutDb(): SupabaseClient | null {
  const url = process.env.SUPABASE_URL?.trim();
  const key = process.env.SUPABASE_PUBLISHABLE_KEY?.trim();
  if (!url || !key) return null;
  return createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } });
}
