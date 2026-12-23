import { describe, expect, it } from "vitest";
import { PRODUCTION_SUPABASE_REF } from "../../../../payments/src/settings_registry";
import { PRODUCTION_REF, paymentsRole } from "../payments-role";

describe("paymentsRole", () => {
  it.each([
    ["the sandbox database in use", { PAYMENTS_SANDBOX_DATABASE_REF: "testref", SUPABASE_URL: "https://testref.supabase.co" }, "sandbox"],
    ["a stale ref on the live database", { PAYMENTS_SANDBOX_DATABASE_REF: "testref", SUPABASE_URL: "https://liveref.supabase.co" }, "live"],
    ["the production database registered as the sandbox", { PAYMENTS_SANDBOX_DATABASE_REF: PRODUCTION_REF, SUPABASE_URL: `https://${PRODUCTION_REF}.supabase.co` }, "live"],
    ["no ref", { SUPABASE_URL: "https://testref.supabase.co" }, "live"],
    ["an invalid URL", { PAYMENTS_SANDBOX_DATABASE_REF: "testref", SUPABASE_URL: "nope" }, "live"],
  ])("%s", (_name, env, role) => expect(paymentsRole(env)).toBe(role));

  it("names the same production ref as the registry", () => expect(PRODUCTION_REF).toBe(PRODUCTION_SUPABASE_REF));
});
