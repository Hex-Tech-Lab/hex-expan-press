// @vitest-environment jsdom
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("../actions", () => ({
  startPublisherAgreementAction: vi.fn(),
  signOutAction: vi.fn(),
}));

vi.mock("framer-motion", () => {
  const MOTION_ONLY_PROPS = new Set([
    "initial",
    "animate",
    "exit",
    "transition",
    "variants",
    "whileTap",
    "whileHover",
    "layout",
  ]);
  const strip = (props: Record<string, unknown>) => {
    const rest: Record<string, unknown> = {};
    for (const key of Object.keys(props)) {
      if (!MOTION_ONLY_PROPS.has(key)) rest[key] = props[key];
    }
    return rest;
  };
  const m = new Proxy(
    {},
    {
      get: (_target, tag) => {
        if (typeof tag !== "string") return undefined;
        return (props: Record<string, unknown>) => React.createElement(tag, strip(props));
      },
    },
  );
  return {
    m,
    AnimatePresence: (props: { children?: React.ReactNode }) => props.children ?? null,
    useReducedMotion: () => true,
  };
});

vi.mock("@iconify/react", () => ({
  Icon: () => null,
  addCollection: vi.fn(),
}));

vi.mock("@iconify-json/lucide/icons.json", () => ({
  default: {},
}));

import { GLOBAL } from "../../../../../payments/src/settings_registry";
import DashboardClient, { type DashboardClientProps } from "../dashboard-client";

let container: HTMLDivElement | null = null;
let root: Root | null = null;

async function renderDashboard(overrides: Partial<DashboardClientProps> = {}): Promise<HTMLDivElement> {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  const props: DashboardClientProps = {
    name: "Ada Lovelace",
    email: "ada@expanpress.com",
    supportEmail: GLOBAL.email.support,
    answersCount: 1,
    answersTarget: 3,
    hasC1: true,
    hasC2: true,
    hasC3: false,
        productId: "p1",
        scope: "",
    ...overrides,
  };
  await act(async () => {
    root!.render(React.createElement(DashboardClient, props));
  });
  return container;
}

afterEach(async () => {
  if (root) {
    await act(async () => {
      root!.unmount();
    });
    root = null;
  }
  container?.remove();
  container = null;
});

describe("DashboardClient agreement status", () => {
  it.each([
    ["in force", { hasC3: true }, "Consents and Agreement Signed", true],
    ["in force, but the current release is not approved", { hasC2: false, hasC3: true }, "Your next step: ", false],
    ["in force, but the accuracy consent is missing", { hasC1: false, hasC3: true }, "Your next step: ", false],
    ["signed but not in force", { hasC3: false, agreementNotInForce: true }, "Signed, not in force yet", false],
  ])("%s", async (_case, props, text, ready) => {
    const el = await renderDashboard(props);
    expect(el.textContent).toContain(text);
    expect(el.textContent?.includes("Consents and Agreement Signed")).toBe(ready);
    // The launch gate checks more than the creator's signatures, so this page never calls the book ready.
    expect(el.textContent).not.toMatch(/ready for release|cleared for release/i);
  });

  it("without the signing service the creator reads that nothing was sent and whom to ask", async () => {
    const el = await renderDashboard({ actionError: "credits" });
    expect(el.textContent).toContain(`Nothing was sent to you. Please try again later, or contact ${GLOBAL.email.support}.`);
    expect(el.textContent).not.toMatch(/credit/i);
  });

  it("a signature that is not in force leads to the explanation, and no button sends a second contract", async () => {
    const step3 = (el: HTMLElement) => [...el.querySelectorAll("main a, main form")].find((node) => node.textContent?.includes("Sign your agreement"));
    const waiting = step3(await renderDashboard({ hasC3: false, agreementNotInForce: true }));
    expect(waiting?.tagName).toBe("A");
    expect(waiting?.getAttribute("href")).toBe("/creator/consents");
    expect(waiting?.textContent).toContain("before you sign again");
  });

  it("an agreement that was never signed keeps its sign button", async () => {
    const el = await renderDashboard({ answersCount: 3, hasC3: false, agreementNotInForce: false });
    expect([...el.querySelectorAll("form")].some((form) => form.textContent?.includes("Sign your agreement"))).toBe(true);
  });
});

describe("DashboardClient: one clear next step", () => {
  const FRESH = { answersCount: 0, answersTarget: 3, hasC1: false, hasC2: false, hasC3: false };
  it.each([
    ["nothing done", {}, "Start with the questions →", 1],
    ["some answers", { answersCount: 1 }, "Go on with the questions →", 1],
    ["all answers", { answersCount: 3 }, "Read and sign →", 2],
    ["one consent", { answersCount: 3, hasC1: true }, "Read and sign →", 2],
    ["both consents", { answersCount: 3, hasC1: true, hasC2: true }, "Read and sign the agreement →", 3],
    ["signed, not in force", { answersCount: 3, hasC1: true, hasC2: true, agreementNotInForce: true }, "See what to do →", 3],
    ["a book without questions", { answersTarget: 0 }, "Read and sign →", 2],
  ])("%s", async (_case, props, cta, step) => {
    const el = await renderDashboard({ ...FRESH, ...props });
    expect([...el.querySelectorAll("[data-next-step]")].map((node) => node.textContent)).toEqual([cta]);
    expect(el.textContent).toContain(`Step ${step} of 3`);
  });

  it.each([
    ["no book is linked yet", { productId: "" }, "We are preparing your book"],
    ["no question points to a page yet", { questionsWithheld: true }, "We are checking the questions about your book"],
  ])("%s: the page offers no text to sign and says that there is nothing to do yet", async (_case, props, text) => {
    const el = await renderDashboard({ ...FRESH, answersTarget: 0, ...props });
    expect(el.textContent).toContain(`${text}. There is nothing for you to do yet`);
    expect(el.textContent).toContain("Step 1 of 3");
    expect(el.textContent).not.toContain("Read and sign →");
    expect(el.textContent).not.toContain("2 short texts to sign");
    expect(el.querySelector("[data-next-step]")).toBeNull();
    expect(el.querySelector('a[href^="/creator/consents"]')).toBeNull();
  });

  it.each([
    ["one consent", { hasC1: true }, "Read and sign →", "Your next step: Confirm and approve"],
    ["signed, not in force", { hasC1: true, hasC2: true, agreementNotInForce: true }, "See what to do →", "Your next step:"],
    ["everything", { hasC1: true, hasC2: true, hasC3: true }, undefined, "nothing left for you to do"],
  ])("questions withheld after %s: what is open stays the next step", async (_case, props, cta, text) => {
    const el = await renderDashboard({ ...FRESH, answersTarget: 0, questionsWithheld: true, ...props });
    expect(el.querySelector("[data-next-step]")?.textContent).toBe(cta);
    expect(el.textContent).toContain(text);
    expect(el.textContent).not.toContain("nothing for you to do yet");
  });

  it("everything signed: no step is asked for", async () => {
    const el = await renderDashboard({ answersCount: 3, answersTarget: 3, hasC1: true, hasC2: true, hasC3: true });
    expect(el.querySelector("[data-next-step]")).toBeNull();
    expect(el.textContent).toContain("nothing left for you to do");
  });

  it("everything signed, but a question is open: the page never says that nothing is left", async () => {
    const el = await renderDashboard({ answersCount: 1, answersTarget: 3, hasC1: true, hasC2: true, hasC3: true });
    expect(el.textContent).toContain("Consents and Agreement Signed. Your next step: Check your book");
    expect(el.textContent).not.toContain("nothing left");
  });

  it.each([
    ["a new question after both consents", { answersCount: 2 }, "Go on with the questions →", "Your next step: Check your book"],
    ["the questions are withheld after both consents", { answersCount: 0, answersTarget: 0, questionsWithheld: true }, undefined, "There is nothing for you to do yet"],
  ])("%s: the agreement waits, as on the server", async (_case, props, cta, text) => {
    const el = await renderDashboard({ ...FRESH, hasC1: true, hasC2: true, ...props });
    expect(el.querySelector("[data-next-step]")?.textContent).toBe(cta);
    expect(el.textContent).toContain(text);
    expect(el.textContent).toContain("Opens after step 1");
    expect([...el.querySelectorAll("form")].some((form) => form.textContent?.includes("Sign your agreement"))).toBe(false);
  });

  it.each([
    ["open questions", { answersCount: 1 }, "Please finish steps 1 and 2 first."],
    ["all answered", { answersCount: 3 }, "Please finish step 2 first."],
    ["questions withheld", { answersTarget: 0, questionsWithheld: true }, "We are checking the questions about your book. After that you can sign"],
  ])("an agreement asked for too early names what is missing: %s", async (_case, props, text) => {
    expect((await renderDashboard({ ...FRESH, c2RequiredBanner: true, ...props })).querySelector('[role="alert"]')?.textContent).toContain(text);
  });

  it("the texts to sign open after the last answer, as in the database", async () => {
    const open = await renderDashboard({ ...FRESH, answersCount: 2 });
    expect(open.querySelector('a[href^="/creator/consents"]')).toBeNull();
    expect(open.textContent).toContain("Opens after step 1");
    expect(open.textContent).not.toContain("2 short texts to sign");
  });

  it("the agreement cannot be started before both consents", async () => {
    const el = await renderDashboard({ ...FRESH, hasC1: true });
    expect([...el.querySelectorAll("form")].some((form) => form.textContent?.includes("Sign your agreement"))).toBe(false);
    expect(el.textContent).toContain("Opens after step 2");
  });

  it("uses no word that only we understand", async () => {
    for (const props of [FRESH, {}, { hasC3: true }]) {
      const el = await renderDashboard(props);
      expect(el.textContent).not.toMatch(/C1|C2|C3|stepper|Executed|Assets|Interactive/);
    }
  });
});

describe("DashboardClient actionError banner", () => {
  it("renders the load_failed alert banner when actionError is load_failed", async () => {
    const el = await renderDashboard({ actionError: "load_failed" });
    const alert = el.querySelector('[role="alert"]');
    expect(alert).not.toBeNull();
    expect(alert?.textContent).toBe(
      "We could not load your agreement status. Please reload. If it keeps happening, contact support.",
    );
  });

  it("asks the creator to try again when the agreement could not be prepared", async () => {
    const el = await renderDashboard({ actionError: "preparing" });
    expect(el.querySelector('[role="alert"]')?.textContent).toMatch(/^Your agreement could not be prepared just now — please try again in a few minutes\. If it keeps happening, contact \S+@\S+\.$/);
  });

  it.each([
    ["name_missing", /signed by you with your full legal name was found, so your agreement was not sent — contact \S+@\S+\.$/],
    ["other_signer", /has to be signed by the person who confirmed the answers about this book, and that was another person of your account\. Please ask them to sign in and open it here\. If they cannot, contact \S+@\S+\.$/],
    ["agreement_missing", /preparing the agreement for this book, so nothing was sent to you yet — contact \S+@\S+\.$/],
    ["email_missing", /no email address your agreement can be sent to, so it was not sent — contact \S+@\S+\.$/],
  ] as const)("does not ask for another try when that cannot help: %s", async (actionError, copy) => {
    const text = (await renderDashboard({ actionError })).querySelector('[role="alert"]')?.textContent;
    expect(text).toMatch(copy);
    expect(text).not.toMatch(/try again/i);
  });

  it("renders no alert banner when actionError is undefined", async () => {
    const el = await renderDashboard();
    expect(el.querySelector('[role="alert"]')).toBeNull();
  });
});
