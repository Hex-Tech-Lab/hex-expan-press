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
  const page = React.createElement(ReviewClient, { items: STEPPER_FOCUS_ITEMS, saved: {}, pdfUrl: null, pdfFailed: false, bookTitle: "T" });
  const container = document.createElement("div");
  container.innerHTML = renderToString(page);
  document.body.appendChild(container);
  const save = [...container.querySelectorAll("button")].find((b) => b.textContent === "Save & next");
  const fields = [...container.querySelectorAll("input[type=radio], #freetext"), save];
  expect(fields.length).toBeGreaterThan(2);
  const off = () => fields.map((field) => field?.matches(":disabled"));
  expect(off()).toEqual(fields.map(() => true));
  const root = await act(async () => hydrateRoot(container, page));
  expect(off()).toEqual(fields.map(() => false));
  await act(async () => root.unmount());
  container.remove();
});
