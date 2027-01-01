// What the release approval (C2) card shows and sends: the exact file, or no form at all.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("../actions", () => ({ signConsentAction: vi.fn() }));
vi.mock("../../dashboard/actions", () => ({ startPublisherAgreementAction: vi.fn() }));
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
    expect(html).toContain("reload this page first");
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

describe("the signed agreement", () => {
  const LINK = 'href="/creator/consents/agreement?product=p1"';

  it.each([
    ["in force", { hasC3: true }, true],
    ["in force, while a new release asks for C2 again", { hasC3: true, hasC2: false }, true],
    ["not in force", { agreementNotInForce: true }, true],
    ["not signed", { hasC2: true }, false],
  ] as const)("%s: the creator can download it only when it is signed", (_name, change, shown) => {
    expect(render({ scope: "?product=p1", ...change }).includes(LINK)).toBe(shown);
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
    expect(html).toContain("close the Firma page and open the agreement again from here");
  });

  it.each([true, false])("is not mentioned otherwise (signed: %s)", (hasC3) => {
    const html = render({ hasC2: true, hasC3 });
    expect(html).not.toContain("not in force yet");
    expect(html.includes(OPEN)).toBe(!hasC3);
  });
});

describe("the card for the answers", () => {
  const FORM = 'value="C1_data_accuracy"';
  it.each([
    ["all answered", {}, true, ""],
    ["open questions", { openQuestions: 2, scope: "?product=p1" }, false, "(2 still open)"],
    ["questions still being checked", { questionsWithheld: true }, false, "There is nothing to confirm yet."],
    ["a later answer", { laterAnswers: true }, true, "sign it once more"],
    ["a later answer and an open question", { laterAnswers: true, openQuestions: 1 }, false, "(1 still open)"],
    ["signed, and a new question is open", { hasC1: true, openQuestions: 1 }, false, "(1 still open)"],
    ["signed, and the questions are withheld", { hasC1: true, questionsWithheld: true }, false, "Consent recorded"],
  ])("%s", (_case, props, form, text) => {
    const html = render({ hasC1: false, ...props });
    expect(html.includes(FORM)).toBe(form);
    expect(html).toContain(text);
  });

  it.each([[{}, true], [{ openQuestions: 1 }, false], [{ questionsWithheld: true }, false]])("the agreement is offered only when the server sends it: %j", (props, offered) => {
    expect(render({ hasC1: true, hasC2: true, hasC3: false, ...props }).includes("Open the agreement")).toBe(offered);
    const signed = render({ hasC1: true, hasC2: true, hasC3: true, ...props });
    expect(signed).toContain("Agreement executed");
    expect(signed.includes("agreement are complete")).toBe(offered);
    const later = render({ hasC1: false, laterAnswers: true, hasC2: true, hasC3: true, ...props });
    expect(later).toContain("Agreement executed");
    expect(later).not.toContain("agreement are complete");
  });

  it("leads to the questions of this book", () => {
    expect(render({ hasC1: false, openQuestions: 2, scope: "?product=p1" })).toContain('href="/creator/review?product=p1"');
  });
});

it("no card shows a word that only we use", () => {
  for (const state of [{}, { hasC1: true }, { hasC1: true, hasC2: true }, { hasC1: true, hasC2: true, agreementNotInForce: true }]) {
    expect(render(state)).not.toMatch(/\(C[123]\)|SHA-256|[Ff]ingerprint/);
  }
});
