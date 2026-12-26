import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ headers: new Map<string, string>(), otp: vi.fn(), capture: vi.fn() }));
vi.mock("next/headers", () => ({ headers: async () => h.headers }));
vi.mock("../../../../src/lib/supabase-ssr", () => ({ createSsrClient: async () => ({ auth: { signInWithOtp: h.otp } }) }));
vi.mock("@sentry/nextjs", async (original) => ({ ...(await original<object>()), captureException: h.capture }));

import { resetDownloadReportThrottle } from "../../../../src/lib/download-faults";
import { pageAddress } from "../../../../src/lib/page-address";
import { signInWithOtpAction } from "../actions";

type Row = Record<"Place" | "Setting" | "Host", string>;
const file = (kind: string) => fileURLToPath(new URL(`../../../../../docs/testing/pairwise/site_address.${kind}`, import.meta.url));
const rowsText = readFileSync(file("rows.tsv"), "utf8");
const [header, ...lines] = rowsText.trim().split("\n").map((line) => line.trim().split("\t"));
const rows = lines.map((values) => Object.fromEntries(values.map((value, i) => [header[i], value])) as Row);

const SETTING: Record<string, string | undefined> = {
  https: "https://shop.example.test",
  www_https: "https://www.shop.example.test",
  http: "http://shop.example.test",
  missing: undefined,
  no_scheme: "shop.example.test",
};
const HOST: Record<string, string | undefined> = {
  own: "shop.example.test",
  own_dot: "shop.example.test.",
  www: "www.shop.example.test",
  listed: "inside.example.test",
  live: "expanpress.com",
  live_www: "www.expanpress.com",
  spoofed: "evil.example.test",
  absent: undefined,
};
const knowsItself = (r: Row) => r.Setting === "https" || r.Setting === "www_https" || (r.Setting === "http" && r.Place !== "production");

describe("a site's own address (pairwise, docs/testing/pairwise/site_address.model.txt)", () => {
  beforeEach(() => {
    h.headers.clear();
    resetDownloadReportThrottle();
    h.capture.mockReset();
    h.otp.mockReset().mockResolvedValue({ data: { session: null }, error: null });
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });
  const stub = (r: Row) => {
    vi.stubEnv("VERCEL_ENV", r.Place);
    vi.stubEnv("NEXT_PUBLIC_SITE_ORIGIN", SETTING[r.Setting]);
    vi.stubEnv("ALLOWED_AUTH_HOSTS", "other.example.test, Inside.example.test.");
    const host = HOST[r.Host];
    if (host) h.headers.set("x-forwarded-host", host);
  };

  it("the rows are what PICT makes from the model", () => {
    expect(execFileSync("/usr/local/bin/pict", [file("model.txt")], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] })).toBe(rowsText);
  });

  it.each(rows)("page address: $Place, setting $Setting", (r) => {
    stub(r);
    expect(pageAddress("/books/ada")).toBe(knowsItself(r) ? `${SETTING[r.Setting]}/books/ada` : undefined);
    // A preview has no address of its own; a production site without one is a fault.
    expect(h.capture).toHaveBeenCalledTimes(!knowsItself(r) && r.Place === "production" ? 1 : 0);
  });

  const signsIn = async (r: Row) => {
    stub(r);
    const form = new FormData();
    form.set("email", "ada@example.test");
    await signInWithOtpAction(form).catch(() => undefined);
    const works = knowsItself(r) || r.Host === "listed";
    expect(h.capture.mock.calls.map(([error]) => (error as Error).message)).toEqual(works ? [] : ["auth email_send failed: SiteOriginMissing"]);
    if (!works) return expect(h.otp).not.toHaveBeenCalled();
    const trusted = ["own", "own_dot", "www", "listed"].includes(r.Host);
    const site = trusted ? `https://${HOST[r.Host]?.replace(/\.$/, "")}` : SETTING[r.Setting];
    expect(h.otp.mock.calls[0][0].options.emailRedirectTo).toBe(`${site}/auth/callback`);
  };
  it.each(rows.filter((r) => r.Place === "production"))("sign-in return address: setting $Setting, host $Host", signsIn);
  // Pairs do not hold every setting with every host, and a listed host is the one that signs in without a setting.
  it.each(Object.keys(SETTING).flatMap((Setting) => ["listed", "live_www"].map((Host) => ({ Place: "production", Setting, Host }))))(
    "sign-in return address, all settings: $Setting, host $Host", signsIn);

  it("a production build without the address fails, and a running site reports it once a minute", () => {
    stub({ Place: "production", Setting: "missing", Host: "own" });
    pageAddress("/books/ada");
    pageAddress("/books/eve");
    expect(h.capture).toHaveBeenCalledTimes(1);
    expect(console.error).toHaveBeenCalledTimes(1);
    vi.stubEnv("NEXT_PHASE", "phase-production-build");
    expect(() => pageAddress("/")).toThrow("does not know its own address");
  });
});
