import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock("next/link", () => ({
  default: (props: { href: string; children?: React.ReactNode }) => React.createElement("a", { href: props.href }, props.children),
}));
vi.mock("../actions", () => ({ signConsentAction: vi.fn() }));
vi.mock("../../dashboard/actions", () => ({ startPublisherAgreementAction: vi.fn() }));

import ConsentCards from "../consent-cards";

const render = (props: { hasC2: boolean; hasC3: boolean; agreementNotInForce: boolean }) =>
  renderToStaticMarkup(React.createElement(ConsentCards, { bookTitle: "Book", hasC1: true, supportEmail: "support@example.test", ...props }));
const OPEN = "Open the agreement";

describe("ConsentCards: an agreement that is not in force", () => {
  it("explains it when a new release reopened C2, without offering the agreement", () => {
    const html = render({ hasC2: false, hasC3: false, agreementNotInForce: true });
    expect(html).toContain("not in force yet");
    expect(html).toContain("support@example.test");
    expect(html).not.toContain(OPEN);
  });

  it("explains it once, and offers a new agreement, when C1 and C2 are given", () => {
    const html = render({ hasC2: true, hasC3: false, agreementNotInForce: true });
    expect(html.split("not in force yet")).toHaveLength(2);
    expect(html).toContain(OPEN);
  });

  it.each([true, false])("says nothing about it otherwise (signed: %s)", (hasC3) => {
    const html = render({ hasC2: true, hasC3, agreementNotInForce: false });
    expect(html).not.toContain("not in force yet");
    expect(html.includes(OPEN)).toBe(!hasC3);
  });
});
