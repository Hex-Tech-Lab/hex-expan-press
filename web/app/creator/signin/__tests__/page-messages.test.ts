// The sign-in page names an outage as one, and never as an expired link.
import { expect, it, vi } from "vitest";
import type { ReactElement } from "react";

vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined }) }));
vi.mock("../signin-client", () => ({ default: () => null }));

import SignInPage from "../page";

const message = async (error: string) =>
  ((await SignInPage({ searchParams: Promise.resolve({ error }) })) as ReactElement<{ mode: string; message?: string }>).props;

it("tells the two failed links apart", async () => {
  expect(await message("auth")).toMatchObject({ mode: "error", message: expect.stringContaining("expired or was already used") });
  expect(await message("auth_unavailable")).toMatchObject({ mode: "error", message: expect.stringContaining("a problem on this site") });
  expect((await message("anything-else")).mode).toBe("form");
});
