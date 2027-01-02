import { afterEach, describe, expect, it, vi } from "vitest";

// Audit H7 (2026-12-19): the sandbox deployment points buyer links at its own host, and is reported if it would send the live one.
afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
  vi.restoreAllMocks(); // each case asserts only its own console lines
});

async function originWith(env: Record<string, string>): Promise<string> {
  for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v);
  vi.resetModules();
  const { GLOBAL } = await import("../src/settings_registry");
  return GLOBAL.delivery.download_origin;
}

describe("delivery.download_origin per deployment", () => {
  it("takes DELIVERY_DOWNLOAD_ORIGIN over the settings value", async () => {
    expect(await originWith({ DELIVERY_DOWNLOAD_ORIGIN: "https://hex-pay-sandbox.vercel.app" })).toBe("https://hex-pay-sandbox.vercel.app");
  });

  it("ignores an origin with a path and keeps the settings value", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await originWith({ DELIVERY_DOWNLOAD_ORIGIN: "https://evil.example/path" })).toBe("https://expanpress.com");
    expect(errors.mock.calls.flat().join(" ")).toContain("DELIVERY_DOWNLOAD_ORIGIN is not an https origin");
  });

  it.each(["https://pay.expanpress.com", "https://PAY-TEST.expanpress.com"])("refuses the checkout host %s, which serves no download page", async (origin) => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await originWith({ DELIVERY_DOWNLOAD_ORIGIN: origin })).toBe("https://expanpress.com");
    expect(errors.mock.calls.flat().join(" ")).toContain("is a checkout host, which serves no download page");
    // On the sandbox database no link goes out at all, rather than one that leads nowhere or to the live site.
    vi.stubEnv("PAYMENTS_SANDBOX_DATABASE_REF", "wmagphohfsbjolssqctf");
    vi.stubEnv("SUPABASE_URL", "https://wmagphohfsbjolssqctf.supabase.co");
    const { buyerLinkOrigin } = await import("../src/settings_registry");
    expect(buyerLinkOrigin()).toBeNull();
    const { unsubscribeHeaders, unsubscribeUrl } = await import("../src/unsubscribe");
    expect(() => unsubscribeUrl("ann@example.com")).toThrow(/no origin/);
    expect(() => unsubscribeHeaders("ann@example.com")).toThrow(/no origin/);
  });

  it("reports a sandbox deployment that still sends the live origin", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await originWith({ PAYMENTS_SANDBOX_DATABASE_REF: "wmagphohfsbjolssqctf" })).toBe("https://expanpress.com");
    expect(errors.mock.calls.flat().join(" ")).toContain("sandbox deployment sends buyers the live download origin");
  });

  it("rejects a malformed host such as https://- and keeps the settings value", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await originWith({ DELIVERY_DOWNLOAD_ORIGIN: "https://-" })).toBe("https://expanpress.com");
    expect(await originWith({ DELIVERY_DOWNLOAD_ORIGIN: "https://a..b" })).toBe("https://expanpress.com");
    expect(errors.mock.calls.flat().join(" ")).toContain("DELIVERY_DOWNLOAD_ORIGIN is not an https origin");
  });

  it("lowercases the override and still reports the live host on a sandbox when only its case differs", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await originWith({ DELIVERY_DOWNLOAD_ORIGIN: "https://EXPANPRESS.COM", PAYMENTS_SANDBOX_DATABASE_REF: "wmagphohfsbjolssqctf" })).toBe(
      "https://expanpress.com",
    );
    expect(errors.mock.calls.flat().join(" ")).toContain("sandbox deployment sends buyers the live download origin");
  });

  it("reports a settings origin of HTTPS://EXPANPRESS.COM on a sandbox, since scheme and host are case-insensitive", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const { loadDeliverySection } = await import("../src/settings_registry");
    loadDeliverySection({ download_origin: "HTTPS://EXPANPRESS.COM" }, "wmagphohfsbjolssqctf");
    expect(errors.mock.calls.flat().join(" ")).toContain("sandbox deployment sends buyers the live download origin");
  });

  it("applies the override and the sandbox check with no global.json delivery section, using the settings sandbox ref", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const { loadDeliverySection } = await import("../src/settings_registry");
    expect(loadDeliverySection(undefined, "wmagphohfsbjolssqctf").download_origin).toBe("https://expanpress.com");
    expect(errors.mock.calls.flat().join(" ")).toContain("sandbox deployment sends buyers the live download origin");
    vi.stubEnv("DELIVERY_DOWNLOAD_ORIGIN", "https://hex-pay-sandbox.vercel.app");
    expect(loadDeliverySection(undefined, "wmagphohfsbjolssqctf").download_origin).toBe("https://hex-pay-sandbox.vercel.app");
  });
});

// PR 187 review F-01: a sandbox deployment refuses to emit a live buyer link instead of only logging it.
const SANDBOX_REF = "wmagphohfsbjolssqctf";
const ON_SANDBOX_DB = { PAYMENTS_SANDBOX_DATABASE_REF: SANDBOX_REF, SUPABASE_URL: `https://${SANDBOX_REF}.supabase.co` };

async function freshModules(env: Record<string, string>) {
  vi.spyOn(console, "error").mockImplementation(() => {});
  // Every case states its own value, so a DELIVERY_DOWNLOAD_ORIGIN in the shell cannot decide the result.
  for (const [k, v] of Object.entries({ DELIVERY_DOWNLOAD_ORIGIN: "", ...env })) vi.stubEnv(k, v);
  vi.resetModules();
  return { registry: await import("../src/settings_registry"), delivery: await import("../src/delivery") };
}

describe("buyer links fail closed on a sandbox deployment", () => {
  it.each([
    ["no override", {}],
    ["an invalid override", { DELIVERY_DOWNLOAD_ORIGIN: "https://evil.example/path" }],
    ["an override naming the live host", { DELIVERY_DOWNLOAD_ORIGIN: "https://EXPANPRESS.COM" }],
    ["an override naming the live host with a trailing dot", { DELIVERY_DOWNLOAD_ORIGIN: "https://expanpress.com." }],
    ["an override naming the live www alias", { DELIVERY_DOWNLOAD_ORIGIN: "https://www.expanpress.com" }],
    ["a settings origin that only the live project serves", { EXPAN_SETTINGS_GLOBAL: JSON.stringify({ delivery: { download_origin: "https://books.example.com" } }) }],
    ["an upper-case sandbox ref", { PAYMENTS_SANDBOX_DATABASE_REF: SANDBOX_REF.toUpperCase() }],
  ])("gives no link origin with %s", async (_name, extra) => {
    const { registry, delivery } = await freshModules({ ...ON_SANDBOX_DB, ...extra });
    expect(registry.buyerLinkOrigin()).toBeNull();
    expect(delivery.productionDeps().origin).toBeNull();
  });

  it("gives the sandbox's own origin when it is set", async () => {
    const { registry } = await freshModules({ ...ON_SANDBOX_DB, DELIVERY_DOWNLOAD_ORIGIN: "https://hex-pay-sandbox.vercel.app" });
    expect(registry.buyerLinkOrigin()).toBe("https://hex-pay-sandbox.vercel.app");
  });

  it("keeps live delivery working when a stray sandbox ref is set on the production database", async () => {
    const { registry } = await freshModules({ ...ON_SANDBOX_DB, SUPABASE_URL: "https://hywqftbcjhfjegypzpzd.supabase.co" });
    expect(registry.buyerLinkOrigin()).toBe("https://expanpress.com");
  });

  it("refuses the sale as retryable before any claim, link or email", async () => {
    const { delivery } = await freshModules(ON_SANDBOX_DB);
    const untouched = (name: string) => () => { throw new Error(`${name} must not run`); };
    const deps = {
      ...delivery.productionDeps(),
      db: new Proxy({}, { get: (_t, k) => untouched(`db.${String(k)}`) }) as never,
      createShortLink: untouched("createShortLink") as never,
      sendEmail: untouched("sendEmail") as never,
    };
    await expect(
      delivery.deliverSaleForWebhook({ provider: "whop", saleId: "s1", productAlias: "p1", buyerEmail: "buyer@example.com" }, deps),
    ).rejects.toMatchObject({ name: "DeliveryPendingError", httpStatus: 503, message: expect.stringContaining("DELIVERY_DOWNLOAD_ORIGIN") });
  });
});
