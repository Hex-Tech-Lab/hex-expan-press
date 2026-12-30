// @vitest-environment jsdom
// An answer given before the page's scripts run is lost, so the server's HTML has the answer fields off and hydration turns them on.
import * as React from "react";
import { act } from "react";
import { hydrateRoot } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { expect, it, vi } from "vitest";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("../actions", () => ({ submitReviewAnswerAction: vi.fn() }));
vi.mock("next/link", async () => (await import("./test-helpers")).mockNextLink());
vi.mock("framer-motion", async () => (await import("./test-helpers")).mockFramerMotion());

import ReviewClient from "../review-client";
import { STEPPER_FOCUS_ITEMS } from "./test-helpers";

it("keeps every answer field and Save off until the scripts run", async () => {
  const items = STEPPER_FOCUS_ITEMS.map((item) => ({ ...item, options: [{ key: "A", label: "Yes" }] }));
  const page = React.createElement(ReviewClient, { items, saved: {}, pdfUrl: null, pdfFailed: false, answersConfirmed: false, bookTitle: "T", scope: "" });
  const container = document.createElement("div");
  container.innerHTML = renderToString(page);
  document.body.appendChild(container);
  // Read again each time: the motion stand-in makes new elements on every render.
  const off = () =>
    [...container.querySelectorAll("input[type=radio], #freetext, button")]
      .filter((field) => field.id === "freetext" || field.matches("input") || field.textContent === "Save & next")
      .map((field) => field.matches(":disabled")); // its own, or that of the fieldset around it
  expect(off()).toEqual([true, true, true]);
  const root = await act(async () => hydrateRoot(container, page));
  expect(off()).toEqual([false, false, false]);
  await act(async () => root.unmount());
  container.remove();
});
