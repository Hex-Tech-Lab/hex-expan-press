// What the release approval (C2) card shows and sends: the exact file, or no form at all.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("../actions", () => ({ signConsentAction: vi.fn() }));
vi.mock("../../dashboard/actions", () => ({ startPublisherAgreementAction: vi.fn() }));
import { consentTextVersion } from "../../../../../payments/src/settings_registry";
import ConsentCards, { type ConsentCardsProps } from "../consent-cards";

const SHA = "a".repeat(64);
const render = (change: Partial<ConsentCardsProps>) =>
  renderToStaticMarkup(createElement(ConsentCards, { productId: "p1", scope: "", bookTitle: "Book", release: { sha256: SHA, fileName: "My_Book.pdf", url: "https://files.example.test/x" }, hasC1: true, hasC2: false, hasC3: false, legalEmail: "legal@example.test", ...change }));

describe("release approval card", () => {
  it("names the file with its fingerprint and sends that fingerprint", () => {
    const html = render({});
    expect(html).toContain("My_Book.pdf");
    expect(html).toContain(`>${SHA}</span>`);
    expect(html).toContain(`<input type="hidden" name="releaseSha256" value="${SHA}"/>`);
    expect(html).toContain('href="https://files.example.test/x"');
    expect(html).toContain("typedName-C2_release_approval");
  });

  it("offers nothing to sign while the file cannot be opened, and says so", () => {
    const html = render({ release: { sha256: SHA, fileName: "My_Book.pdf", url: null } });
    expect(html).toContain("be opened right now");
    expect(html).not.toContain("Read this file");
    expect(html).not.toContain("typedName-C2_release_approval");
  });

  it("offers nothing to sign while there is no file", () => {
    const html = render({ release: null });
    expect(html).toContain("ready to approve yet");
    expect(html).not.toContain("typedName-C2_release_approval");
  });

  it("still names the approved file once it is signed", () => {
    const html = render({ hasC2: true });
    expect(html).toContain("My_Book.pdf");
    expect(html).not.toContain("typedName-C2_release_approval");
  });
});

describe("the wording a creator signs", () => {
  // A creator's signature names the version, so these words belong to v1.4. Another text needs another version, released by a migration.
  it("is that of version 1.4", () => {
    expect(consentTextVersion()).toBe("v1.4");
    const text = render({ hasC1: false }).replace(/<[^>]+>/g, "").replace(/\s+/g, " ").replace(/ ,/g, ",");
    expect(text).toContain("My answers to the review questions are true and accurate to the best of my knowledge, and I will inform ExpanPress promptly, by email to legal@example.test, if any of them stops being true.");
    expect(text).toContain("I have had the chance to review the final Work, including the figures and data in it and the points flagged for my confirmation. I confirm that the content drawn from my Material is accurate, and I approve the Work for release. ExpanPress alone decides the title, cover, design, product description, language and price.");
  });
});

describe("an agreement that is not in force", () => {
  const OPEN = "Open the agreement";

  it("is explained when a new release reopened C2, without offering the agreement", () => {
    const html = render({ agreementNotInForce: true, supportEmail: "support@example.test" });
    expect(html).toContain("not in force yet");
    expect(html).toContain("support@example.test");
    expect(html).not.toContain(OPEN);
  });

  it("is explained once, and a new agreement is offered, when C1 and C2 are given", () => {
    const html = render({ hasC2: true, agreementNotInForce: true });
    expect(html.split("not in force yet")).toHaveLength(2);
    expect(html).toContain(OPEN);
  });

  it.each([true, false])("is not mentioned otherwise (signed: %s)", (hasC3) => {
    const html = render({ hasC2: true, hasC3 });
    expect(html).not.toContain("not in force yet");
    expect(html.includes(OPEN)).toBe(!hasC3);
  });
});
