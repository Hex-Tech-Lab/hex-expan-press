import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { DEFAULT_GLOBAL } from "../../payments/src/settings_registry";
import { BUYER_UPDATES_CONSENT_LABEL } from "../src/lib/buyer-email";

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
    // Whop, for example, has no parameter for the address, so its page asks for it again.
    expect(privacy).toContain("some payment providers then show it filled in, with others you type it again");
    // Delivery goes to the address the provider reports with the payment.
    expect(privacy).toContain("We send your e-book to the address on the payment.");
    expect(page("terms.html")).toContain("emailed after successful payment, to the address on your payment");
  });

  it("privacy: every mention of the updates box covers what the box says", () => {
    expect(BUYER_UPDATES_CONSENT_LABEL).toContain("about this purchase, related updates, and similar books or material");
    expect(page("privacy.html")).toMatch(/updates related to your purchase, and offers and news of similar books and material from\s+ExpanPress\s*, only when you opt in/);
    expect(page("../../privacy.html")).toContain("updates related to a purchase, and offers and news of similar books and material, only when opted in");
    // Sections 1, 3, 8 and 9 name the same choice in short.
    expect(page("privacy.html").match(/updates and offers from us/g)).toHaveLength(4);
    for (const name of ["privacy.html", "../../privacy.html"]) expect(page(name)).not.toMatch(/product(?:\/| and )(?:new-)?release updates/);
  });

  it("providers: every service names what it really keeps", () => {
    const providers = page("providers.html");
    expect(providers).not.toMatch(/support messages|Short-lived/);
    expect(providers).toContain("Mailbox for our contact addresses");
    expect(providers).toContain("for each click the time, country, city, device, browser, the page you came from and, outside the EU, the IP address");
    expect(providers).toContain("Resend keeps sent emails for 30 days.");
  });

  it("preview reader: the note does not call an outside voice our own", () => {
    expect(JSON.stringify(DEFAULT_GLOBAL)).not.toMatch(/uses its own [^"]*voices/);
  });
});
