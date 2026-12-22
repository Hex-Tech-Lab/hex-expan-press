"use client";

/**
 * Paddle overlay checkout button (ADR-0050). Initializes Paddle.js on mount
 * ONLY after the environment/token gate resolves (never initialize with a
 * guessed environment), then opens the overlay with the customData fields
 * the webhook adapter uses: custom_data.product_id (required) and, when the
 * page already knows it, custom_data.email. Without an email the buyer types
 * it in the overlay and the adapter resolves it from the Paddle customer.
 * custom_data.reference_id carries the captured storefront attribution (same
 * <src>[:<dub_id>] shape Polar receives), read at click time.
 */

import { useEffect, useMemo, useState, type ReactNode } from "react";
import { initializePaddle } from "@paddle/paddle-js";
import type { Paddle } from "@paddle/paddle-js";
import { storedAttributionRef } from "../../lib/attribution";
import { paddleClientToken, resolvePaddleEnvironment } from "../../lib/paddle-env";

interface PaddleCheckoutButtonProps {
  priceId: string;
  productId: string;
  email?: string;
  theme?: "light" | "dark";
  children?: ReactNode;
  className?: string;
}

/** The overlay's customData — the webhook adapter's custom_data contract. */
export function paddleCustomData(productId: string, email?: string): Record<string, string> {
  return { product_id: productId, reference_id: storedAttributionRef(), ...(email ? { email } : {}) };
}

export function PaddleCheckoutButton({ priceId, productId, email, theme = "light", children = "Buy now", className }: PaddleCheckoutButtonProps) {
  // NEXT_PUBLIC_* values are build-time inlined: resolve once, never guess.
  const { envCheck, token } = useMemo(
    () => {
      const check = resolvePaddleEnvironment(process.env.NEXT_PUBLIC_PADDLE_ENVIRONMENT);
      return { envCheck: check, token: check.ok ? paddleClientToken() : null };
    },
    [],
  );

  const unavailableReason = !envCheck.ok
    ? envCheck.reason
    : token === null
      ? "NEXT_PUBLIC_PADDLE_CLIENT_TOKEN is not configured"
      : null;

  const [paddle, setPaddle] = useState<Paddle | null>(null);
  const [loadFailedReason, setLoadFailedReason] = useState<string | null>(null);

  useEffect(() => {
    if (!envCheck.ok || token === null) {
      console.error(unavailableReason ?? "Paddle checkout unavailable");
      return;
    }
    let cancelled = false;
    void initializePaddle({
      token,
      environment: envCheck.env,
      checkout: { settings: { displayMode: "overlay", theme } },
    })
      .then((instance) => {
        if (cancelled) return;
        if (instance) setPaddle(instance);
        else {
          const reason = "Paddle checkout failed to load";
          console.error(reason);
          setLoadFailedReason(reason);
        }
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        const reason = "Paddle checkout failed to load";
        console.error(reason, err);
        setLoadFailedReason(reason);
      });
    return () => {
      cancelled = true;
    };
  }, [envCheck, theme, token, unavailableReason]);

  const openCheckout = () => {
    if (!paddle) return;
    paddle.Checkout.open({
      items: [{ priceId, quantity: 1 }],
      customData: paddleCustomData(productId, email),
      ...(email ? { customer: { email } } : {}),
      settings: { displayMode: "overlay", theme },
    });
  };

  const unavailable = unavailableReason ?? loadFailedReason;

  const disabled = unavailable !== null || paddle === null;

  return (
    <button
      type="button"
      onClick={openCheckout}
      disabled={disabled}
      className={`min-h-11 focus-visible:outline focus-visible:outline-[3px] focus-visible:outline-offset-2 focus-visible:outline-[#E8622C]${className ? ` ${className}` : ""}`}
    >
      {unavailable !== null ? "Checkout unavailable" : children}
    </button>
  );
}