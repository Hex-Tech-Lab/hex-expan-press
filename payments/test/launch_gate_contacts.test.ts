import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const switchState = vi.hoisted(() => ({ enabled: true }));
vi.mock("../src/settings_registry.ts", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../src/settings_registry.ts")>();
  return { ...orig, saleContactsCaptureOn: () => switchState.enabled };
});

import { assertLaunchConsents } from "../src/launch_gate.ts";

const SHA = "a".repeat(64);
const ok = (body: unknown) => {
  const n = Array.isArray(body) ? body.length : 0;
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-range": n ? `0-${n - 1}/${n}` : "*/0" },
  });
};

const baseFetch = (saleContactsRes: () => Response | Promise<Response>): typeof fetch =>
  (async (url: string | URL | Request) => {
    const target = String(url);
    if (target.includes("/rest/v1/sale_contacts")) return saleContactsRes();
    if (target.includes("/rest/v1/products")) return ok([{ id: "p1", creator_id: "cr1", release_sha256: SHA }]);
    if (target.includes("/rest/v1/creators")) return ok([{ is_house: true }]);
    if (target.includes("/rest/v1/house_release_pins")) return ok([{ sha256: SHA }]);
    if (target.includes("/rest/v1/creator_terms")) return ok([{ creator_split_pct: "0.00", effective_from: "2026-01-01T00:00:00Z" }]);
    throw new Error(`unexpected URL: ${target}`);
  }) as unknown as typeof fetch;

describe("launch_gate sale_contacts refusal", () => {
  beforeEach(() => {
    switchState.enabled = true;
    vi.stubEnv("SUPABASE_URL", "https://db.invalid");
    vi.stubEnv("SUPABASE_SECRET_KEY", "test-key");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("refuses launch when sale_contacts_capture_enabled is off, without querying the table", async () => {
    switchState.enabled = false;
    const f = vi.fn(baseFetch(() => ok([])));
    await expect(assertLaunchConsents("p1", f as unknown as typeof fetch)).rejects.toThrow(
      /launch blocked: p1: buyer contact capture is off/,
    );
    expect(f).not.toHaveBeenCalled();
  });

  it.each([
    ["HTTP 404", () => new Response(JSON.stringify({ code: "PGRST205", message: "Could not find the table" }), { status: 404 })],
    ["PostgREST PGRST205", () => new Response(JSON.stringify({ code: "PGRST205", message: "missing" }), { status: 400 })],
    ["Postgres 42P01", () => new Response(JSON.stringify({ code: "42P01", message: "relation does not exist" }), { status: 400 })],
  ])("refuses launch with missing-table reason on %s", async (_label, respond) => {
    await expect(assertLaunchConsents("p1", baseFetch(respond))).rejects.toThrow(
      /launch blocked: p1: sale_contacts table is missing/,
    );
  });

  it.each([
    ["HTTP 500", () => new Response("internal error", { status: 500 })],
    ["HTTP 403", () => new Response("forbidden", { status: 403 })],
    ["network failure", () => Promise.reject(new Error("ECONNRESET"))],
    ["unparseable body", () => new Response("<html>bad</html>", { status: 200 })],
  ])("refuses launch with unreadable-table reason on %s", async (_label, respond) => {
    await expect(assertLaunchConsents("p1", baseFetch(respond))).rejects.toThrow(
      /launch blocked: p1: sale_contacts table is unreadable/,
    );
  });

  it("allows launch when capture is on, sale_contacts is readable, and release gate passes", async () => {
    await expect(assertLaunchConsents("p1", baseFetch(() => ok([])))).resolves.toBeUndefined();
  });
});
