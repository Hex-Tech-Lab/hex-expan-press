// The words on the consent cards and the version stored with a signature go together. The test stands here because it needs the shared
// settings, which the creator area's own files do not import (payments/test/fault_reporter.test.ts).
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("../app/creator/consents/actions", () => ({ signConsentAction: vi.fn() }));
vi.mock("../app/creator/dashboard/actions", () => ({ startPublisherAgreementAction: vi.fn() }));
import { consentTextVersion } from "../../payments/src/settings_registry";
import ConsentCards from "../app/creator/consents/consent-cards";

describe("the wording a creator signs", () => {
  // A creator's signature names the version, so these words belong to v1.4. Another text needs another version, released by a migration.
  it("is that of version 1.4", () => {
    expect(consentTextVersion()).toBe("v1.4");
    const html = renderToStaticMarkup(createElement(ConsentCards, {
      productId: "p1", scope: "", bookTitle: "Book", release: { sha256: "a".repeat(64), fileName: "My_Book.pdf", url: "https://files.example.test/x" },
      hasC1: false, hasC2: false, hasC3: false, legalEmail: "legal@example.test",
    }));
    expect(html).toContain('href="mailto:legal@example.test"');
    // Both forms send the version, and signConsentAction refuses another one.
    expect(html.split(`<input type="hidden" name="textVersion" value="${consentTextVersion()}"/>`)).toHaveLength(3);
    const text = html.replace(/<[^>]+>/g, "").replace(/\s+/g, " ").replace(/ ,/g, ",");
    expect(text).toContain("My answers to the review questions are true and accurate to the best of my knowledge, and I will inform ExpanPress promptly, by email to legal@example.test, if any of them stops being true.");
    expect(text).toContain("I have had the chance to review the final Work, including the figures and data in it and the points flagged for my confirmation. I confirm that the content drawn from my Material is accurate, and I approve the Work for release. ExpanPress alone decides the title, cover, design, product description, language and price.");
    // Agreement 1.8: the online documents rank below the signed agreement.
    expect(text).toContain("If they differ from your signed agreement, the agreement comes first:");
    expect(text).not.toContain("incorporates by reference");
  });
});
