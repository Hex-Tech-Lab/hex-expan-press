import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  DEFAULT_GLOBAL,
  loadAdminSection,
  loadBookPreviewSection,
  loadBrandingSection,
  loadDeliverySection,
  loadEmailAddressSection,
  loadEmailSection,
  loadLandingSection,
  loadPaymentsSection,
  loadStorefrontSection,
  loadUsageWatchSection,
  loadGlobalFrom,
  sectionOverlay,
  type GlobalSettings,
} from "../src/settings_registry";

// A present section that is not a JSON object (a string, number, boolean or array, for example in global.json) must fall back
// to its defaults and be reported, not throw from the `in` operator and not fail silently. An absent section (undefined or null)
// falls back silently, as before.
type Loader = (raw: unknown) => unknown;
type SectionKey = keyof GlobalSettings;

const LOADERS: Array<[string, Loader, SectionKey]> = [
  ["loadPaymentsSection", loadPaymentsSection as Loader, "payments"],
  ["loadStorefrontSection", loadStorefrontSection as Loader, "storefront"],
  ["loadBrandingSection", loadBrandingSection as Loader, "branding"],
  ["loadUsageWatchSection", loadUsageWatchSection as Loader, "usage_watch"],
  ["loadDeliverySection", loadDeliverySection as Loader, "delivery"],
  ["loadBookPreviewSection", loadBookPreviewSection as Loader, "book_preview"],
  ["loadEmailSection", loadEmailSection as Loader, "email"],
  ["loadAdminSection", loadAdminSection as Loader, "admin"],
  ["loadLandingSection", loadLandingSection as Loader, "landing"],
  ["loadEmailAddressSection", loadEmailAddressSection as Loader, "email_address"],
];

const SCALARS: Array<[string, unknown]> = [
  ["a string", "bad"],
  ["a number", 7],
  ["a boolean", true],
  ["an array", [1, 2]],
  ["an empty string", ""],
  ["zero", 0],
  ["false", false],
];

const ABSENT: Array<[string, unknown]> = [
  ["undefined", undefined],
  ["null", null],
];

// The admin loader reads two env overrides. They are cleared for every case so the expected defaults do not depend on the
// runner's environment, and restored afterwards.
const ADMIN_ENV = ["ADMIN_USER_IDS", "ADMIN_AUDIT_LOG_PAGE_SIZE"] as const;
const savedAdminEnv: Record<string, string | undefined> = {};

beforeEach(() => {
  for (const key of ADMIN_ENV) {
    savedAdminEnv[key] = process.env[key];
    delete process.env[key];
  }
});

afterEach(() => {
  for (const key of ADMIN_ENV) {
    if (savedAdminEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedAdminEnv[key];
  }
  vi.restoreAllMocks();
});

describe.each(LOADERS)("%s", (_name, load, section) => {
  it.each(SCALARS)("returns the defaults for %s and reports it", (_label, value) => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(load(value)).toEqual(DEFAULT_GLOBAL[section]);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining(`section ${section} is not an object`));
  });

  it.each(ABSENT)("returns the defaults for an absent section (%s) without reporting it", (_label, value) => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(load(value)).toEqual(DEFAULT_GLOBAL[section]);
    expect(errorSpy).not.toHaveBeenCalled();
  });
});

describe("env overrides still apply when the admin section is a scalar", () => {
  it("reads ADMIN_USER_IDS from the env, and reports the scalar section", () => {
    process.env.ADMIN_USER_IDS = "11111111-1111-4111-8111-111111111111";
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const out = loadAdminSection("bad" as unknown as Record<string, unknown>);
    expect(out.admin_user_ids).toEqual(["11111111-1111-4111-8111-111111111111"]);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining("section admin is not an object"));
  });
});

describe("paddle.overlay inside the payments section", () => {
  it("a scalar paddle.overlay falls back to its default and is reported", () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const out = loadPaymentsSection({ paddle: { overlay: "bad" } } as unknown as Record<string, unknown>);
    expect(out.paddle.overlay).toEqual(DEFAULT_GLOBAL.payments.paddle.overlay);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining("section paddle.overlay is not an object"));
  });
});

// paddle and paddle.api_base are nested inside the payments section. A scalar at either level must fall back and be reported,
// the same as paddle.overlay, not be read as an empty object.
describe("paddle and paddle.api_base inside the payments section", () => {
  it("a scalar paddle section falls back to its default and is reported", () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const out = loadPaymentsSection({ paddle: "bad" } as unknown as Record<string, unknown>);
    expect(out.paddle).toEqual(DEFAULT_GLOBAL.payments.paddle);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining("section paddle is not an object"));
  });

  it("a scalar paddle.api_base falls back to its default and is reported", () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const out = loadPaymentsSection({ paddle: { api_base: "bad" } } as unknown as Record<string, unknown>);
    expect(out.paddle.api_base).toEqual(DEFAULT_GLOBAL.payments.paddle.api_base);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining("section paddle.api_base is not an object"));
  });

  it("an absent paddle.api_base falls back silently", () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const out = loadPaymentsSection({ paddle: {} } as unknown as Record<string, unknown>);
    expect(out.paddle).toEqual(DEFAULT_GLOBAL.payments.paddle);
    expect(errorSpy).not.toHaveBeenCalled();
  });
});

// Nested objects that were read without a shape check (branding.colors, usage_watch.vercel/supabase/upstash/endpoints):
// a scalar must resolve to the same result as an absent value and be reported.
describe("nested objects read without a shape check were silent: now reported", () => {
  it("a scalar branding.colors resolves like an absent one and is reported", () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const out = loadBrandingSection({ colors: "bad" } as unknown as Record<string, unknown>);
    expect(out).toEqual(loadBrandingSection({}));
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining("section branding.colors is not an object"));
  });

  it.each(["vercel", "supabase", "upstash", "endpoints"] as const)(
    "a scalar usage_watch.%s resolves like an absent one and is reported",
    (key) => {
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const out = loadUsageWatchSection({ [key]: "bad" } as unknown as Record<string, unknown>);
      expect(out).toEqual(loadUsageWatchSection({}));
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining(`section usage_watch.${key} is not an object`));
    },
  );

  it("an absent usage_watch.vercel is silent", () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    loadUsageWatchSection({});
    expect(errorSpy).not.toHaveBeenCalled();
  });

});

describe("sectionOverlay: the eight top-level global.json sections merged over their defaults", () => {
  it.each([
    ["a string", "bad"],
    ["a number", 7],
    ["a boolean", true],
    ["an array", ["a", "b"]],
    ["an empty string", ""],
    ["zero", 0],
    ["false", false],
  ])("merges nothing for %s and reports it", (_label, value) => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(sectionOverlay("server", value)).toEqual({});
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining("section server is not an object"));
  });

  it.each([
    ["undefined", undefined],
    ["null", null],
  ])("merges nothing for an absent section (%s) without reporting it", (_label, value) => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(sectionOverlay("server", value)).toEqual({});
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it("returns an object section as given, so its keys merge over the defaults", () => {
    const section = { port: 3000 };
    expect(sectionOverlay("server", section)).toBe(section);
  });
});

describe("loadGlobalFrom: the top-level wiring with a scalar section in global.json", () => {
  const OVERLAY_SECTIONS = ["paths", "tool_paths", "server", "defaults", "handles", "product_slug", "portal", "consent"] as const;

  it.each(OVERLAY_SECTIONS)("a scalar %s keeps the defaults and is reported, with no indexed keys", (section) => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const out = loadGlobalFrom({ [section]: "bad" });
    expect(out[section]).toEqual(DEFAULT_GLOBAL[section]);
    expect(Object.keys(out[section])).not.toContain("0");
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining(`section ${section} is not an object`));
    vi.restoreAllMocks();
  });

  it("an object section merges over its defaults, keeping the default keys", () => {
    const out = loadGlobalFrom({ paths: { custom_marker: "x" } });
    expect(out.paths).toEqual({ ...DEFAULT_GLOBAL.paths, custom_marker: "x" });
  });

  it("a non-object global.json (a scalar top-level file) falls back to the whole defaults", () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const out = loadGlobalFrom("bad");
    expect(out.server).toEqual(DEFAULT_GLOBAL.server);
    const reported = [...errorSpy.mock.calls, ...warnSpy.mock.calls].map((args) => args.join(" "));
    expect(reported.some((line) => line.includes("missing or unusable"))).toBe(true);
    vi.restoreAllMocks();
  });
});

describe("loadGlobalFrom: every section wired in loadGlobal falls back to its defaults for a scalar", () => {
  const ALL_SECTIONS = [
    "paths", "tool_paths", "server", "defaults", "handles", "product_slug", "portal", "consent",
    "payments", "delivery", "landing", "storefront", "book_preview", "email_address", "email", "branding", "admin",
    "usage_watch", "endpoints", "voice_narration",
  ] as const;

  // endpoints and voice_narration report through their own loaders, so their messages differ from the sectionOverlay wording.
  const REPORTED: Record<string, string> = {
    endpoints: "invalid endpoints section",
    voice_narration: "invalid voice_narration section",
  };

  it.each(ALL_SECTIONS)("a scalar %s resolves to the defaults, with no indexed keys, and is reported", (section) => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const out = loadGlobalFrom({ [section]: "bad" }) as unknown as Record<string, unknown>;
    expect(out[section]).toEqual(DEFAULT_GLOBAL[section]);
    expect(Object.keys(out[section] as object)).not.toContain("0");
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining(REPORTED[section] ?? `section ${section} is not an object`));
    vi.restoreAllMocks();
  });
});

describe("loadGlobalFrom: every non-object top-level file falls back whole", () => {
  it.each([
    ["undefined", undefined],
    ["null", null],
    ["an empty string", ""],
    ["an array", [1, 2]],
    ["a number", 7],
  ])("%s falls back to the defaults with the missing-or-unusable report", (_label, value) => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const out = loadGlobalFrom(value);
    // The whole result, not two fields: a regression that corrupts any other setting must fail here too.
    expect(out).toEqual(DEFAULT_GLOBAL);
    // Main reports a missing global.json at the missing-settings level: a warning outside production, an error in production.
    const reported = [...errorSpy.mock.calls, ...warnSpy.mock.calls].map((args) => args.join(" "));
    expect(reported.some((line) => line.includes("missing or unusable"))).toBe(true);
    vi.restoreAllMocks();
  });
});

describe("loadGlobalFrom: the admin section keeps the env overrides at the top level", () => {
  it("a missing global.json still applies ADMIN_USER_IDS from the env (production runs with no file)", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    process.env.ADMIN_USER_IDS = "33333333-3333-4333-8333-333333333333";
    const out = loadGlobalFrom(undefined);
    expect(out.admin.admin_user_ids).toEqual(["33333333-3333-4333-8333-333333333333"]);
    vi.restoreAllMocks();
  });
});
