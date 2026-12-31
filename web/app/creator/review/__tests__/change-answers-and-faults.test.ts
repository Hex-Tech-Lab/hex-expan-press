// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const h = vi.hoisted(() => ({ submit: vi.fn(), capture: vi.fn(), getDocument: vi.fn() }));
vi.mock("../actions", () => ({ submitReviewAnswerAction: h.submit }));
vi.mock("@sentry/nextjs", () => ({ captureException: h.capture }));
vi.mock("pdfjs-dist", () => ({ GlobalWorkerOptions: {}, getDocument: h.getDocument }));
vi.mock("next/link", async () => (await import("./test-helpers")).mockNextLink());
vi.mock("framer-motion", async () => (await import("./test-helpers")).mockFramerMotion());

import ReviewClient from "../review-client";
import { STEPPER_FOCUS_ITEMS as ITEMS } from "./test-helpers";

const SAVED = Object.fromEntries(ITEMS.map((item) => [item.id, { choice: null, freeText: `answer ${item.code}` }]));
let container: HTMLDivElement;
let root: Root;

const render = (props: { saved?: typeof SAVED; answersConfirmed?: boolean | "unknown"; pdfUrl?: string | null; kind?: string } = {}) =>
  act(async () => {
    const items = ITEMS.map((item) => ({ ...item, kind: props.kind ?? item.kind }));
    root.render(React.createElement(ReviewClient, { items, saved: props.saved ?? {}, pdfUrl: props.pdfUrl ?? null, pdfFailed: false, answersConfirmed: props.answersConfirmed ?? false, supportEmail: "agreements@example.test", bookTitle: "Book", scope: "" }));
  });
const button = (text: string) => [...container.querySelectorAll("button")].find((b) => b.textContent?.includes(text)) as HTMLButtonElement;
const box = () => container.querySelector("textarea") as HTMLTextAreaElement;
const write = (text: string) =>
  act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box(), text);
    box().dispatchEvent(new Event("input", { bubbles: true }));
  });
const press = (text: string) =>
  act(async () => {
    button(text).click();
    await vi.advanceTimersByTimeAsync(600);
  });

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  h.submit.mockResolvedValue({ ok: true });
  vi.spyOn(console, "error").mockImplementation(() => {});
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("a creator who has answered everything", () => {
  it("can look at the answers, change one, and comes back to the end", async () => {
    await render({ saved: SAVED });
    expect(container.textContent).toContain("Every answer is saved and logged");
    await press("Look at or change my answers");
    expect(box().value).toBe("answer Q1");
    await press("Save & next"); // unchanged: nothing is sent
    expect(h.submit).not.toHaveBeenCalled();
    expect(box().value).toBe("answer Q2");
    await write("corrected");
    await press("Save & next");
    expect(h.submit).toHaveBeenCalledExactlyOnceWith("i2", null, "corrected");
    expect(box().value).toBe("answer Q3");
    await press("Save & next");
    expect(container.textContent).toContain("Every answer is saved and logged");
  });
});

it("the wait after the last answer does not close the questions that were just opened again", async () => {
  const { i3: _open, ...two } = SAVED;
  await render({ saved: two as typeof SAVED });
  await write("last answer");
  await act(async () => {
    button("Save & next").click();
    await vi.advanceTimersByTimeAsync(100);
  });
  await act(async () => {
    button("Look at or change my answers").click();
    await vi.advanceTimersByTimeAsync(600);
  });
  expect(box().value).toBe("answer Q1");
  expect(button("Save & next").disabled).toBe(false);
});

it("a text that was cleared does not come back", async () => {
  await render({ saved: SAVED });
  await press("Look at or change my answers");
  await press("Save & next");
  await write("");
  await press("Back");
  await press("Save & next");
  expect(box().value).toBe("");
});

it("when it could not be read whether the answers are confirmed, the page says so", async () => {
  await render({ saved: SAVED, answersConfirmed: "unknown" });
  expect(button("Look at or change my answers")).toBeUndefined();
  expect(container.textContent).toContain("please reload this page in a moment");
  expect(container.textContent).not.toContain("You have confirmed");
});

it("answers the creator has signed for are not opened again; the page says whom to write to", async () => {
  await render({ saved: SAVED, answersConfirmed: true });
  expect(button("Look at or change my answers")).toBeUndefined();
  expect(container.textContent).toContain("Please write to agreements@example.test");
});

describe("a fault in the creator's browser", () => {
  const SIGNED = "https://db.example.test/book.pdf?token=secret";
  it("a book that does not open is reported without its signed address, and the page says what to do", async () => {
    h.getDocument.mockReturnValue({ promise: Promise.reject(Object.assign(new Error(`Unexpected server response (403) while retrieving PDF "${SIGNED}"`), { name: "ResponseException" })) });
    await render({ pdfUrl: SIGNED });
    await act(async () => void (await vi.advanceTimersByTimeAsync(50)));
    expect(container.textContent).toContain("The book did not open. Please reload the page.");
    expect(h.capture).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ message: "review pdf_load failed: ResponseException" }), { tags: { surface: "review", step: "pdf_load" } });
    expect(container.textContent + JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain("token=");
  });

  it("an answer that cannot be sent is reported and stays in the box", async () => {
    h.submit.mockRejectedValue(new TypeError("Failed to fetch"));
    await render();
    await write("my answer");
    await press("Save & next");
    expect(container.textContent).toContain("Could not save — check your connection and try again.");
    expect(box().value).toBe("my answer");
    expect(h.capture).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ message: "review answer_save failed: TypeError" }), { tags: { surface: "review", step: "answer_save" } });
  });
});

it("a kind of question that is only ours is not shown", async () => {
  await render({ kind: "choice" });
  expect([...container.querySelectorAll("span")].map((span) => span.textContent)).not.toContain("choice");
});
