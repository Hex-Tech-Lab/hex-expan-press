import { describe, expect, it } from "vitest";
import { PRODUCTION_SUPABASE_REF } from "../src/settings_registry";
import { PRODUCTION_DATABASE_REF, assertNotProductionDatabase } from "../../tests/setup/providers.setup";

describe("test setup guard (audit H7)", () => {
  it("refuses the same production ref the registry refuses", () => {
    expect(PRODUCTION_DATABASE_REF).toBe(PRODUCTION_SUPABASE_REF);
  });

  it("throws on a production SUPABASE_URL or NEXT_PUBLIC_SUPABASE_URL, in any case", () => {
    expect(() => assertNotProductionDatabase({ SUPABASE_URL: `https://${PRODUCTION_SUPABASE_REF}.supabase.co` })).toThrow(/SUPABASE_URL points at the production database/);
    expect(() => assertNotProductionDatabase({ NEXT_PUBLIC_SUPABASE_URL: `https://${PRODUCTION_SUPABASE_REF.toUpperCase()}.SUPABASE.CO/rest` })).toThrow(/NEXT_PUBLIC_SUPABASE_URL/);
  });

  it("throws on the production host written with a trailing dot", () => {
    expect(() => assertNotProductionDatabase({ SUPABASE_URL: `https://${PRODUCTION_SUPABASE_REF}.supabase.co.` })).toThrow(/production database/);
  });

  it("lets a test database, a blank value and a non-URL through", () => {
    expect(() => assertNotProductionDatabase({ SUPABASE_URL: "https://wmagphohfsbjolssqctf.supabase.co" })).not.toThrow();
    expect(() => assertNotProductionDatabase({ SUPABASE_URL: "", NEXT_PUBLIC_SUPABASE_URL: "not a url" })).not.toThrow();
  });
});
