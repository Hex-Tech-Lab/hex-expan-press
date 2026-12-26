// What the release approval (C2) card shows and sends: the exact file, or no form at all.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock("../actions", () => ({ signConsentAction: vi.fn() }));
vi.mock("../../dashboard/actions", () => ({ startPublisherAgreementAction: vi.fn() }));
import ConsentCards, { type ConsentCardsProps } from "../consent-cards";

const SHA = "a".repeat(64);
const render = (change: Partial<ConsentCardsProps>) =>
  renderToStaticMarkup(createElement(ConsentCards, { bookTitle: "Book", release: { sha256: SHA, fileName: "My_Book.pdf", url: "https://files.example.test/x" }, hasC1: true, hasC2: false, hasC3: false, ...change }));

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
