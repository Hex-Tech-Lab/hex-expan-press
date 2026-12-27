// @vitest-environment jsdom
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const overlayMock = vi.hoisted(() => ({
  openPaddleOverlay: vi.fn(),
}));

vi.mock("../src/lib/paddle-overlay", () => ({
  openPaddleOverlay: (...args: unknown[]) => overlayMock.openPaddleOverlay(...args),
}));

import { BuyerEmailStep } from "../src/components/storefront/buyer-email-step";
import { BUYER_UPDATES_CONSENT_LABEL, buyerDeliveryNotice } from "../src/lib/buyer-email";
import { DEFAULT_GLOBAL } from "../../payments/src/settings_registry";

const PRODUCT_ID = "57596c19-c550-4bde-b17a-e87b86d005c5";
const PADDLE_CLIENT = { token: "test_tok_client", environment: "sandbox" as const };

let container: HTMLDivElement | null = null;
let root: Root | null = null;

function mount(paddleClient: typeof PADDLE_CLIENT | null = PADDLE_CLIENT, railProvider: string | null = null) {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(
      React.createElement(BuyerEmailStep, {
        action: "/api/billing/checkout",
        productId: PRODUCT_ID,
        domains: [...DEFAULT_GLOBAL.email_address.typo_domains],
        maxEmailLength: DEFAULT_GLOBAL.email_address.max_length,
        deliveryText: buyerDeliveryNotice(
          DEFAULT_GLOBAL.delivery.buyer_typical_minutes,
          DEFAULT_GLOBAL.delivery.buyer_support_after_hours,
          DEFAULT_GLOBAL.email.reply_to,
        ),
        updatesConsentText: BUYER_UPDATES_CONSENT_LABEL,
        initialAttribution: { src: "ig" },
        paddleClient,
        railProvider,
      }),
    );
  });
  return container;
}

function setInput(el: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  act(() => {
    setter.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

afterEach(() => {
  if (root) {
    act(() => root!.unmount());
    root = null;
  }
  container?.remove();
  container = null;
  overlayMock.openPaddleOverlay.mockReset();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("BuyerEmailStep carries the labelled rail to the route (merchant-of-record pin)", () => {
  it("native POST form (no Paddle overlay) carries the labelled rail as a hidden input", () => {
    const el = mount(null, "creem");
    const input = el.querySelector('input[name="rail"]') as HTMLInputElement | null;
    expect(input?.value).toBe("creem");
  });

  it("no hidden rail input when no rail is labelled (multi-rail page)", () => {
    const el = mount(null, null);
    expect(el.querySelector('input[name="rail"]')).toBeNull();
  });

  it("JSON submit sends the labelled rail in the body, so the route can pin it", async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      json: async () => ({ ok: true, kind: "redirect", redirectUrl: "https://creem.io/payment/prod_1" }),
    }));
    vi.stubGlobal("fetch", fetchMock);
    Object.defineProperty(window, "location", { value: { ...window.location, assign: vi.fn() }, writable: true });

    const el = mount(PADDLE_CLIENT, "creem");
    setInput(el.querySelector("#buyer-email")!, "buyer@example.com");
    setInput(el.querySelector("#buyer-email-confirm")!, "buyer@example.com");
    await act(async () => {
      el.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });

    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(JSON.parse(init.body as string)).toMatchObject({ rail: "creem" });
  });

  it("JSON submit omits the rail key when no rail is labelled", async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      json: async () => ({ ok: true, kind: "redirect", redirectUrl: "https://paddle.com/x" }),
    }));
    vi.stubGlobal("fetch", fetchMock);
    Object.defineProperty(window, "location", { value: { ...window.location, assign: vi.fn() }, writable: true });

    const el = mount(PADDLE_CLIENT, null);
    setInput(el.querySelector("#buyer-email")!, "buyer@example.com");
    setInput(el.querySelector("#buyer-email-confirm")!, "buyer@example.com");
    await act(async () => {
      el.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });

    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(JSON.parse(init.body as string)).not.toHaveProperty("rail");
  });
});

describe("BuyerEmailStep with a saved address that starts with a capital", () => {
  it("turns the buy button on and shows no mismatch", () => {
    const el = mount();
    const button = el.querySelector('button[type="submit"]') as HTMLButtonElement;
    setInput(el.querySelector("#buyer-email")!, "Buyer@example.com");
    expect(button.disabled).toBe(true);
    setInput(el.querySelector("#buyer-email-confirm")!, "buyer@example.com");
    expect(button.disabled).toBe(false);
    expect(el.textContent).not.toContain("do not match");
  });
});

describe("BuyerEmailStep client overlay & redirect flows", () => {
  it("submits confirmed email + consent as JSON and opens the Paddle overlay on paddle_overlay response", async () => {
    const payload = {
      items: [{ priceId: "pri_1", quantity: 1 }],
      customer: { email: "buyer@example.com" },
      customData: { order_ref: "ig", buyer_consent: "false" },
      settings: {
        displayMode: "overlay" as const,
        theme: "light" as const,
        locale: "en",
        successUrl: "https://expanpress.com/books/ada/thanks",
      },
    };
    const fetchMock = vi.fn(async () => ({
      ok: true,
      json: async () => ({ ok: true, kind: "paddle_overlay", payload }),
    }));
    vi.stubGlobal("fetch", fetchMock);
    overlayMock.openPaddleOverlay.mockResolvedValue(undefined);

    const el = mount();
    setInput(el.querySelector("#buyer-email")!, "buyer@example.com");
    setInput(el.querySelector("#buyer-email-confirm")!, "buyer@example.com");
    // Audit H3: the updates box starts unticked, so an untouched form sends buyer_consent false.
    const checkbox = el.querySelector('input[name="buyer_consent"]') as HTMLInputElement;
    expect(checkbox.checked).toBe(false);

    await act(async () => {
      el.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(JSON.parse(init.body as string)).toEqual({
      product: PRODUCT_ID,
      buyer_email: "buyer@example.com",
      buyer_email_confirm: "buyer@example.com",
      buyer_consent: false,
      src: "ig",
    });
    expect(overlayMock.openPaddleOverlay).toHaveBeenCalledWith(PADDLE_CLIENT, payload);
  });

  it("follows redirectUrl without opening Paddle.js when the server routes another provider", async () => {
    const assign = vi.fn();
    Object.defineProperty(window, "location", {
      value: { ...window.location, assign },
      writable: true,
    });
    const fetchMock = vi.fn(async () => ({
      ok: true,
      json: async () => ({ ok: true, kind: "redirect", redirectUrl: "https://creem.io/payment/prod_1" }),
    }));
    vi.stubGlobal("fetch", fetchMock);

    const el = mount();
    setInput(el.querySelector("#buyer-email")!, "buyer@example.com");
    setInput(el.querySelector("#buyer-email-confirm")!, "buyer@example.com");

    await act(async () => {
      el.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });

    expect(overlayMock.openPaddleOverlay).not.toHaveBeenCalled();
    expect(assign).toHaveBeenCalledWith("https://creem.io/payment/prod_1");
  });

  it("shows an accessible alert if Paddle.js fails to open", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: true,
        json: async () => ({
          ok: true,
          kind: "paddle_overlay",
          payload: { items: [{ priceId: "pri_1", quantity: 1 }], customData: {}, settings: { displayMode: "overlay", theme: "light", locale: "en", successUrl: "https://expanpress.com/books/a/thanks" } },
        }),
      })),
    );
    overlayMock.openPaddleOverlay.mockRejectedValueOnce(new Error("blocked"));

    const el = mount();
    setInput(el.querySelector("#buyer-email")!, "buyer@example.com");
    setInput(el.querySelector("#buyer-email-confirm")!, "buyer@example.com");

    await act(async () => {
      el.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });

    const alert = el.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain("Checkout could not be opened");
  });
});
