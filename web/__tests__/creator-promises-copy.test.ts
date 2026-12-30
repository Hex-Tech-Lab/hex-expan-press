import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import Home, { metadata as homeMetadata } from "../app/page";
import { DETAILS } from "../src/components/landing/landing-page";

vi.mock("../app/globals.css", () => ({}));

/** What the software or the creator agreement does not give, so no page may promise it. */
const NOT_GIVEN = /approve every page|to payouts|voiceprint|legally protected/i;

afterEach(() => vi.unstubAllEnvs());

describe("the creators' home promises only what is delivered", () => {
  it("rendered page, step texts and page descriptions", async () => {
    const { metadata: siteMetadata } = await import("../app/layout");
    const shown = [
      renderToStaticMarkup(createElement(Home)),
      JSON.stringify(DETAILS),
      JSON.stringify(homeMetadata),
      JSON.stringify(siteMetadata),
    ];
    for (const text of shown) expect(text).not.toMatch(NOT_GIVEN);
    // The description says what the creator does decide.
    expect(shown[2]).toContain("approve it for release");
    expect(shown[3]).toContain("approve it for release");
  });

  it.each([
    [undefined, "COMING SOON"],
    ["", "COMING SOON"],
    ["false", "COMING SOON"],
    ["true", "NOW ONBOARDING"],
  ])("NEXT_PUBLIC_ONBOARDING_ACTIVE=%s shows %s", (value, text) => {
    vi.stubEnv("NEXT_PUBLIC_ONBOARDING_ACTIVE", value);
    const html = renderToStaticMarkup(createElement(Home));
    expect(html).toContain(text);
    expect(html.includes("Founding creators are joining")).toBe(value === "true");
  });
});
