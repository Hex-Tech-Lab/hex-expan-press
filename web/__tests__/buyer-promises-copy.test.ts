import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { DEFAULT_GLOBAL } from "../../payments/src/settings_registry";

const page = (name: string) =>
  readFileSync(path.resolve(import.meta.dirname, "../public/books/legal", name), "utf8").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");

describe("the buyers' pages promise only what the software does", () => {
  it("privacy: the referral tag, the marketing choice and support messages are described as they are handled", () => {
    const privacy = page("privacy.html");
    // Whop receives no referral tag, no buyer page sets a preference cookie, and nothing sends news of new editions.
    expect(privacy).toContain("With some payment providers we pass this tag along with your order, so the sale can be credited; with others we do not.");
    expect(privacy).not.toMatch(/ep_marketing_optin|new editions/);
    expect(privacy).toContain("stored with your order, not in a cookie");
    expect(privacy).toContain("They stay in our mailbox, not in the order database.");
    // The nightly deletion also holds an address when a payment message about the order was rejected.
    expect(privacy).toContain("or we could not process a payment message about it");
  });

  it("providers: every service names what it really keeps", () => {
    const providers = page("providers.html");
    expect(providers).not.toMatch(/support messages|Short-lived/);
    expect(providers).toContain("Mailbox for our support addresses");
    expect(providers).toContain("for each click the time, approximate place, device, browser");
    expect(providers).toContain("Resend keeps sent emails for 30 days.");
  });

  it("preview reader: the note does not call an outside voice our own", () => {
    expect(JSON.stringify(DEFAULT_GLOBAL)).not.toMatch(/uses its own [^"]*voices/);
  });
});
