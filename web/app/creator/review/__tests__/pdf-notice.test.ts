// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";

vi.mock("../actions", () => ({ submitReviewAnswerAction: vi.fn() }));
vi.mock("next/link", async () => (await import("./test-helpers")).mockNextLink());
vi.mock("framer-motion", async () => (await import("./test-helpers")).mockFramerMotion());

import ReviewClient from "../review-client";

const NONE = "No review PDF was attached to your product yet.";
const FAILED = "Your review PDF could not be opened just now.";

it.each([
  ["has no PDF", false, NONE, FAILED],
  ["has a PDF whose link failed", true, FAILED, NONE],
])("tells the creator the truth when the product %s", async (_case, pdfFailed, shown, hidden) => {
  const container = document.createElement("div");
  const root = createRoot(container);
  const items = [{ id: "q1", code: "Q1", kind: "confirm", question: "Question?", options: [], anchorPage: 1 }];
  await act(async () => root.render(React.createElement(ReviewClient, { items, saved: {}, pdfUrl: null, pdfFailed, answersConfirmed: false, bookTitle: "Book", scope: "" })));
  expect(container.textContent).toContain(shown);
  expect(container.textContent).not.toContain(hidden);
  await act(async () => root.unmount());
});
