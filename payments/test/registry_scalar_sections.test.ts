import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Passthrough spy: the real reporter still writes its console line (several assertions depend on it), and every call is recorded
// so a test can assert the report that reaches Sentry: its area, level and tags.
vi.mock("../src/fault_reporter", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/fault_reporter")>();
  return { reportPaymentFault: vi.fn(actual.reportPaymentFault) };
});

import { reportPaymentFault } from "../src/fault_reporter";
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

// The missing-file level and the reporter's console method depend on NODE_ENV and VERCEL_ENV (isProductionRuntime). Every test
// starts with NODE_ENV "test" and no VERCEL_ENV, a test that needs production sets NODE_ENV itself, and both are restored afterwards.
const RUNTIME_ENV = ["NODE_ENV", "VERCEL_ENV"] as const;
const savedRuntimeEnv: Record<string, string | undefined> = {};

// A fault_reporter report whose tags.path is fallback_in_effect, as plain objects. A test that reloads the registry passes that
// reload's mock, because a reload gives the reporter a new mock instance.
type FaultReport = { message: string; area: string; level: string | undefined; tags: Record<string, string> };
function fallbackReports(mock: typeof reportPaymentFault = reportPaymentFault): FaultReport[] {
  return vi
    .mocked(mock)
    .mock.calls.filter(([, ctx]) => ctx.tags?.path === "fallback_in_effect")
    .map(([err, ctx]) => ({
      message: err instanceof Error ? err.message : String(err),
      area: ctx.area,
      level: ctx.level,
      tags: ctx.tags ?? {},
    }));
}

beforeEach(() => {
  vi.mocked(reportPaymentFault).mockClear();
  for (const key of ADMIN_ENV) {
    savedAdminEnv[key] = process.env[key];
    delete process.env[key];
  }
  for (const key of RUNTIME_ENV) savedRuntimeEnv[key] = process.env[key];
  process.env.NODE_ENV = "test";
  delete process.env.VERCEL_ENV;
});

afterEach(() => {
  for (const key of ADMIN_ENV) {
    if (savedAdminEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedAdminEnv[key];
  }
  for (const key of RUNTIME_ENV) {
    if (savedRuntimeEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedRuntimeEnv[key];
  }
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe.each(LOADERS)("%s", (_name, load, section) => {
  it.each(SCALARS)("returns the defaults for %s and reports it", (_label, value) => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(load(value)).toEqual(DEFAULT_GLOBAL[section]);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining(`section ${section} is not an object`));
    expect(fallbackReports()).toEqual([
      expect.objectContaining({
        area: "settings_registry.providers",
        level: "error",
        tags: expect.objectContaining({ path: "fallback_in_effect", file: "global.json" }),
      }),
    ]);
  });

  it.each(ABSENT)("returns the defaults for an absent section (%s) without reporting it", (_label, value) => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(load(value)).toEqual(DEFAULT_GLOBAL[section]);
    expect(errorSpy).not.toHaveBeenCalled();
    expect(fallbackReports()).toEqual([]);
  });
});

describe("the delivery env override still applies when the delivery section is malformed (audit H7)", () => {
  it.each(SCALARS)("takes DELIVERY_DOWNLOAD_ORIGIN for %s, and reports the section", (_label, value) => {
    vi.stubEnv("DELIVERY_DOWNLOAD_ORIGIN", "https://hex-pay-sandbox.vercel.app");
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(loadDeliverySection(value as never).download_origin).toBe("https://hex-pay-sandbox.vercel.app");
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining("section delivery is not an object"));
  });

  it("still reports a sandbox deployment that would send the live origin", () => {
    vi.stubEnv("DELIVERY_DOWNLOAD_ORIGIN", "");
    vi.stubEnv("PAYMENTS_SANDBOX_DATABASE_REF", "");
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    loadDeliverySection("bad" as never, "wmagphohfsbjolssqctf");
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining("sandbox deployment sends buyers the live download origin"));
  });

  it.each([["a valid", {}], ["a malformed", "bad"], ["no", undefined]])("loadGlobalFrom passes the sandbox ref of global.json on, with %s delivery section", (_label, delivery) => {
    vi.stubEnv("DELIVERY_DOWNLOAD_ORIGIN", "");
    vi.stubEnv("PAYMENTS_SANDBOX_DATABASE_REF", "");
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    loadGlobalFrom({ payments: { sandbox_database_ref: "wmagphohfsbjolssqctf" }, ...(delivery === undefined ? {} : { delivery }) });
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining("sandbox deployment sends buyers the live download origin"));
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
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const out = loadGlobalFrom("bad");
    expect(out.server).toEqual(DEFAULT_GLOBAL.server);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("inline fallbacks in effect"));
    vi.restoreAllMocks();
  });
});

describe("loadGlobalFrom: every section wired in loadGlobal falls back to its defaults for a scalar", () => {
  const ALL_SECTIONS = [
    "paths", "tool_paths", "server", "defaults", "handles", "product_slug", "portal", "consent",
    "payments", "delivery", "landing", "storefront", "book_preview", "email_address", "email", "branding", "admin",
    "usage_watch", "endpoints", "voice_narration", "watermark",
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
    expect(fallbackReports()).toHaveLength(1);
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
  ])("%s falls back to the defaults and reports the fallback", (_label, value) => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const out = loadGlobalFrom(value);
    // The whole result, not two fields: a regression that corrupts any other setting must fail here too.
    expect(out).toEqual(DEFAULT_GLOBAL);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("inline fallbacks in effect"));
    vi.restoreAllMocks();
  });
});

describe("loadGlobalFrom: the admin section keeps the env overrides at the top level", () => {
  it("a missing global.json still applies ADMIN_USER_IDS from the env (production runs with no file)", () => {
    // NODE_ENV is "test" (set in beforeEach), so the missing file is a warning and goes to console.warn.
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    process.env.ADMIN_USER_IDS = "33333333-3333-4333-8333-333333333333";
    const out = loadGlobalFrom(undefined);
    expect(out.admin.admin_user_ids).toEqual(["33333333-3333-4333-8333-333333333333"]);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("inline fallbacks in effect"));
  });
});

describe("loadGlobalFrom(undefined): a missing global.json is a warning outside production and an error in production", () => {
  it("is a warning through console.warn with NODE_ENV test", () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    loadGlobalFrom(undefined);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("global.json is missing or unusable"));
    expect(errorSpy).not.toHaveBeenCalled();
    expect(fallbackReports()).toEqual([]);
    expect(vi.mocked(reportPaymentFault).mock.calls).toEqual([
      [expect.any(Error), expect.objectContaining({ area: "settings_registry.providers", level: "warning", tags: { path: "file_missing" } })],
    ]);
  });

  it("is an error through console.error with NODE_ENV production", () => {
    process.env.NODE_ENV = "production";
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    loadGlobalFrom(undefined);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining("global.json is missing or unusable"));
    expect(vi.mocked(reportPaymentFault).mock.calls).toEqual([
      [expect.any(Error), expect.objectContaining({ area: "settings_registry.providers", level: "error", tags: { path: "file_missing" } })],
    ]);
  });
});

// consent.evidence_path is nested inside the consent section. A present non-object must keep the default object and be reported
// (it used to replace the default and fall back silently in consentEvidencePathRules). A partial object merges over the defaults.
describe("consent.evidence_path: a present non-object keeps the default and is reported", () => {
  it.each([
    ["a string", "bad"],
    ["an array", ["a", "b"]],
    ["a number", 7],
  ])("%s keeps the default evidence_path and is reported", (_label, value) => {
    const out = loadGlobalFrom({ consent: { evidence_path: value } });
    expect(out.consent.evidence_path).toEqual(DEFAULT_GLOBAL.consent.evidence_path);
    expect(fallbackReports()).toEqual([
      expect.objectContaining({
        area: "settings_registry.providers",
        level: "error",
        message: expect.stringContaining("section consent.evidence_path is not an object"),
        tags: expect.objectContaining({ path: "fallback_in_effect", file: "global.json" }),
      }),
    ]);
  });

  it("an absent evidence_path keeps the default silently", () => {
    const out = loadGlobalFrom({ consent: { text_version: "v-test" } });
    expect(out.consent.evidence_path).toEqual(DEFAULT_GLOBAL.consent.evidence_path);
    expect(fallbackReports()).toEqual([]);
  });

  it("a partial object merges over the default keys and is not reported", () => {
    const out = loadGlobalFrom({ consent: { evidence_path: { user_id_pattern: "^abc$" } } });
    expect(out.consent.evidence_path).toEqual({ ...DEFAULT_GLOBAL.consent.evidence_path, user_id_pattern: "^abc$" });
    expect(fallbackReports()).toEqual([]);
  });
});

describe("consent text values: a present value that is not usable text is reported and falls back", () => {
  it.each([
    ["a number", 7],
    ["an empty string", ""],
    ["blank text", "  "],
    ["an object", {}],
  ])("%s keeps every default and is named in one report", (_label, value) => {
    const out = loadGlobalFrom({
      consent: { text_version: value, evidence_path: { user_id_pattern: value, envelope_id_pattern: value } },
    });
    expect(out.consent).toEqual(DEFAULT_GLOBAL.consent);
    expect(fallbackReports()).toHaveLength(1);
    for (const name of ["consent.text_version", "consent.evidence_path.user_id_pattern", "consent.evidence_path.envelope_id_pattern"]) {
      expect(fallbackReports()[0].message).toContain(name);
    }
  });

  it("null counts as absent: the defaults apply without a report", () => {
    const out = loadGlobalFrom({ consent: { text_version: null, evidence_path: { user_id_pattern: null } } });
    expect(out.consent).toEqual(DEFAULT_GLOBAL.consent);
    expect(fallbackReports()).toEqual([]);
  });

  it("only the unusable value falls back; the valid ones are kept", () => {
    const out = loadGlobalFrom({ consent: { text_version: "v9", evidence_path: { user_id_pattern: 5, envelope_id_pattern: "^x$" } } });
    expect(out.consent).toEqual({
      text_version: "v9",
      evidence_path: { user_id_pattern: DEFAULT_GLOBAL.consent.evidence_path.user_id_pattern, envelope_id_pattern: "^x$" },
    });
    expect(fallbackReports()).toHaveLength(1);
    expect(fallbackReports()[0].message).toContain("consent.evidence_path.user_id_pattern");
    expect(fallbackReports()[0].message).not.toMatch(/text_version|envelope_id_pattern/);
  });
});

// consentEvidencePathRules reads the module-level GLOBAL, so each case reloads the registry with its own global.json through
// EXPAN_SETTINGS_GLOBAL (the setup file points that variable at the committed fixture).
describe("consentEvidencePathRules: a present non-object falls back and is reported; an invalid regex still throws", () => {
  it("a string evidence_path compiles the default rules and is reported", async () => {
    vi.stubEnv("EXPAN_SETTINGS_GLOBAL", JSON.stringify({ consent: { evidence_path: "bad" } }));
    vi.resetModules();
    const m = await import("../src/settings_registry");
    const fault = await import("../src/fault_reporter");
    const rules = m.consentEvidencePathRules();
    expect(rules.userId.source).toBe(DEFAULT_GLOBAL.consent.evidence_path.user_id_pattern);
    expect(rules.envelopeId.source).toBe(DEFAULT_GLOBAL.consent.evidence_path.envelope_id_pattern);
    expect(fallbackReports(fault.reportPaymentFault)).toEqual([
      expect.objectContaining({ message: expect.stringContaining("section consent.evidence_path is not an object") }),
    ]);
  });

  it("a valid partial evidence_path compiles the same user rule and the default envelope rule", async () => {
    const pattern = DEFAULT_GLOBAL.consent.evidence_path.user_id_pattern;
    vi.stubEnv("EXPAN_SETTINGS_GLOBAL", JSON.stringify({ consent: { evidence_path: { envelope_id_pattern: "^[a-z]{1,8}$" } } }));
    vi.resetModules();
    const m = await import("../src/settings_registry");
    const rules = m.consentEvidencePathRules();
    expect(rules.userId.source).toBe(pattern);
    expect(rules.envelopeId.source).toBe("^[a-z]{1,8}$");
  });

  it.each(["user_id_pattern", "envelope_id_pattern"])("an invalid %s still throws, so the caller refuses before any upload", async (key) => {
    vi.stubEnv("EXPAN_SETTINGS_GLOBAL", JSON.stringify({ consent: { evidence_path: { [key]: "(" } } }));
    vi.resetModules();
    const m = await import("../src/settings_registry");
    expect(() => m.consentEvidencePathRules()).toThrow(SyntaxError);
  });
});

// landing.fallbacks is read nowhere in the code base, so a valid object is kept as written (replaced wholesale, as before). A string
// or an array is not an object: it is reported and the default object is used.
describe("landing.fallbacks: a present non-object is reported and falls back; a valid object is kept as written", () => {
  it.each([
    ["a string", "bad"],
    ["an array", ["Book", "Creator"]],
    ["a number", 3],
  ])("%s falls back to the default fallbacks and is reported", (_label, value) => {
    const out = loadLandingSection({ fallbacks: value } as unknown as Record<string, unknown>);
    expect(out.fallbacks).toEqual(DEFAULT_GLOBAL.landing.fallbacks);
    expect(fallbackReports()).toEqual([
      expect.objectContaining({ message: expect.stringContaining("section landing.fallbacks is not an object") }),
    ]);
  });

  it("an absent fallbacks keeps the default silently", () => {
    const out = loadLandingSection({ disclaimers: DEFAULT_GLOBAL.landing.disclaimers });
    expect(out.fallbacks).toEqual(DEFAULT_GLOBAL.landing.fallbacks);
    expect(fallbackReports()).toEqual([]);
  });

  it("a valid object is kept as written and is not reported", () => {
    const fallbacks = { title: "Book", creator: "Author" };
    const out = loadLandingSection({ fallbacks } as unknown as Record<string, unknown>);
    expect(out.fallbacks).toEqual(fallbacks);
    expect(fallbackReports()).toEqual([]);
  });
});

// loadDataProviders reads providers.json "data". A present non-object is reported with file providers.json and the inline providers
// are used. An absent one falls back silently.
describe("providers.json data: a present non-object is reported; an absent one is silent", () => {
  it("a string data section is reported with file providers.json and the inline providers are in effect", async () => {
    vi.stubEnv("EXPAN_SETTINGS_PROVIDERS", JSON.stringify({ payments: {}, data: "bad" }));
    vi.resetModules();
    const m = await import("../src/settings_registry");
    const fault = await import("../src/fault_reporter");
    expect(m.DATA_PROVIDERS.hikerapi.base).toBe("https://api.hikerapi.com");
    expect(fallbackReports(fault.reportPaymentFault)).toEqual([
      expect.objectContaining({
        area: "settings_registry.providers",
        message: expect.stringContaining("providers.json section data is not an object"),
        tags: expect.objectContaining({ path: "fallback_in_effect", file: "providers.json" }),
      }),
    ]);
  });

  it("an absent data section is silent and the inline providers are in effect", async () => {
    vi.stubEnv("EXPAN_SETTINGS_PROVIDERS", JSON.stringify({ payments: {} }));
    vi.resetModules();
    const m = await import("../src/settings_registry");
    const fault = await import("../src/fault_reporter");
    expect(m.DATA_PROVIDERS.hikerapi.base).toBe("https://api.hikerapi.com");
    expect(fallbackReports(fault.reportPaymentFault)).toEqual([]);
  });
});

// storefront.book_assets entries: a recognised field with a wrong type was dropped without a report. It is now named in the report.
describe("storefront.book_assets entries: a recognised field with the wrong type is reported", () => {
  it("a non-string preview_pdf and a non-boolean is_sample are named in one report and dropped", () => {
    const out = loadStorefrontSection({
      book_assets: { duane: { preview_pdf: 5, is_sample: "yes", cover_image: "/c.png" } },
    } as unknown as Record<string, unknown>);
    expect(out.book_assets.duane).toEqual({ cover_image: "/c.png" });
    expect(fallbackReports()).toEqual([
      expect.objectContaining({
        message: expect.stringContaining("book_assets.duane.preview_pdf"),
        tags: expect.objectContaining({ path: "fallback_in_effect" }),
      }),
    ]);
    expect(fallbackReports()[0].message).toContain("book_assets.duane.is_sample");
  });

  it("null counts as absent for every field and is not reported", () => {
    const entry = { book_registry: null, cover_image: null, preview_pdf: null, preview_audio_manifest: null, is_sample: null };
    const out = loadStorefrontSection({ book_assets: { duane: entry } } as unknown as Record<string, unknown>);
    expect(out.book_assets.duane).toEqual({ cover_image: null, preview_pdf: null, preview_audio_manifest: null });
    expect(fallbackReports()).toEqual([]);
  });

  it.each(["book_registry", "cover_image", "preview_audio_manifest"])("a number in %s is reported", (field) => {
    const out = loadStorefrontSection({ book_assets: { duane: { [field]: 5 } } } as unknown as Record<string, unknown>);
    expect(out.book_assets.duane).toEqual({});
    expect(fallbackReports()).toHaveLength(1);
    expect(fallbackReports()[0].message).toContain(`book_assets.duane.${field}`);
  });

  it("a valid entry is not reported", () => {
    loadStorefrontSection({ book_assets: { duane: { cover_image: "/c.png", is_sample: true } } } as unknown as Record<string, unknown>);
    expect(fallbackReports()).toEqual([]);
  });
});
