import { describe, expect, it } from "vitest";
import { PRODUCTION_SUPABASE_REF } from "../src/settings_registry";
import { PRODUCTION_DATABASE_REF } from "../../tests/setup/providers.setup";

describe("test setup guard (audit H7)", () => {
  it("refuses the same production ref the registry refuses", () => {
    expect(PRODUCTION_DATABASE_REF).toBe(PRODUCTION_SUPABASE_REF);
  });
});
