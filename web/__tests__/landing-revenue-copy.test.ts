import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import LandingPage from "../src/components/landing/landing-page";
import MaxMotionProvider from "../src/components/motion/max-motion-provider";

/** The text a visitor reads: the rendered page without its tags, so a string in a source comment does not count. */
function landingText(): string {
  const html = renderToStaticMarkup(
    createElement(
      MaxMotionProvider,
      null,
      createElement(LandingPage, { onboarding: true, supportEmail: "support@example.test", browseBooks: null }),
    ),
  );
  return html.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ");
}

describe("landing revenue-share copy", () => {
  it("ties the revenue share to the creator agreement, not a monthly schedule", () => {
    const text = landingText();
    expect(text).toContain("You receive a share of revenue as set out in your creator agreement.");
    expect(text).not.toMatch(/share of revenue every month/i);
  });
});
