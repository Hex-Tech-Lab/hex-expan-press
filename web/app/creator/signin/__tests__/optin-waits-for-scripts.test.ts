import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";

vi.mock("../actions", () => ({ signInWithGoogleAction: vi.fn(), signInWithOtpAction: vi.fn() }));

import SignInClient from "../signin-client";

it("before the scripts run the updates box cannot be changed, because an untick would not be sent", () => {
  const html = renderToStaticMarkup(React.createElement(SignInClient, { mode: "form", optinDefault: true }));
  const box = /<input[^>]*id="optin"[^>]*>/.exec(html)?.[0] ?? "";
  expect(box).toMatch(/ disabled=""/);
  expect(box).toMatch(/ checked=""/);
});
