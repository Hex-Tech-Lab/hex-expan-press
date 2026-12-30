import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import path from "node:path";

// Every registry fault must reach the fault reporter. The reporter is mocked, so these tests assert the call; console and Sentry output are not exercised.
vi.mock("../src/fault_reporter", () => ({ reportPaymentFault: vi.fn() }));

// Test-controlled view of data/settings: a map from file name to raw text. Any other path reads the real disk.
// exact: full paths, for a test that gives two candidate directories different contents.
// denied: file name -> the error code its read fails with (EACCES, EIO, ENOTDIR).
const fsState = vi.hoisted(() => ({ files: {} as Record<string, string>, exact: {} as Record<string, string>, denied: {} as Record<string, string> }));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const find = (p: string) => Object.keys(fsState.files).find((k) => p.endsWith(`/${k}`));
  return {
    ...actual,
    existsSync: (p: string) => p in fsState.exact || find(p) !== undefined || (!/\/(?:providers|global)\.json$/.test(p) && actual.existsSync(p)),
    // providers.json is always test-controlled: a file on the real disk (in the main checkout) must never leak in.
    // Absent here means ENOENT (the loader reads once and treats ENOENT as missing), and a denied name means EACCES.
    // lstat must agree with the reads: an absent providers.json or global.json does not exist, even if the real checkout has one.
    lstatSync: (...args: Parameters<typeof actual.lstatSync>) => {
      const [p, options] = args;
      // A dangling link: the entry exists (lstat succeeds) but its target is gone, so the read reports ENOENT.
      if (typeof p === "string" && Object.keys(fsState.denied).some((d) => p.endsWith(`/${d}`) && fsState.denied[d] === "ENOENT")) {
        return {} as ReturnType<typeof actual.lstatSync>;
      }
      const absent = typeof p === "string" && find(p) === undefined && (p.endsWith("/providers.json") || p.endsWith("/global.json"));
      if (absent) {
        if (typeof options === "object" && options !== null && (options as { throwIfNoEntry?: boolean }).throwIfNoEntry === false) return undefined;
        throw Object.assign(new Error(`ENOENT: no such file or directory, lstat '${String(p)}'`), { code: "ENOENT" });
      }
      return actual.lstatSync(...args);
    },
    readFileSync: (p: string, enc: BufferEncoding) => {
      const failing = Object.keys(fsState.denied).find((d) => p.endsWith(`/${d}`));
      if (failing !== undefined) {
        const code = fsState.denied[failing] ?? "EIO";
        throw Object.assign(new Error(`${code}: test error, open '${p}'`), { code });
      }
      if (p in fsState.exact) return fsState.exact[p];
      const k = find(p);
      if (k !== undefined) return fsState.files[k];
      if (p.endsWith("/providers.json") || p.endsWith("/global.json")) {
        throw Object.assign(new Error(`ENOENT: no such file or directory, open '${p}'`), { code: "ENOENT" });
      }
      return actual.readFileSync(p, enc);
    },
  };
});

import { allProvidersOff, parsePaymentProviders, DEFAULT_PAYMENT_PROVIDERS } from "../src/settings_registry";

describe("providers.json: an unreadable file is not treated as missing", () => {
  beforeEach(() => {
    fsState.denied = {};
  });

  it("a providers.json that cannot be read (EACCES) switches every provider off, and the error names the cause", async () => {
    fsState.denied = { "providers.json": "EACCES" };
    const fr = await import("../src/fault_reporter");
    vi.mocked(fr.reportPaymentFault).mockClear();
    // The loader runs when the registry module loads, so the reporter is cleared before that import.
    const m = await import("../src/settings_registry");
    expect(m.isEnabledPaymentProvider("whop")).toBe(false);
    expect(fr.reportPaymentFault).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringContaining("EACCES") }),
      expect.objectContaining({ level: "error" }),
    );
  });

  it("an I/O error (EIO) on providers.json switches every provider off and is not read as missing", async () => {
    fsState.denied = { "providers.json": "EIO" };
    const fr = await import("../src/fault_reporter");
    vi.mocked(fr.reportPaymentFault).mockClear();
    const m = await import("../src/settings_registry");
    expect(m.isEnabledPaymentProvider("whop")).toBe(false);
    expect(fr.reportPaymentFault).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringContaining("EIO") }),
      expect.objectContaining({ level: "error" }),
    );
  });

  it("a dangling providers.json (the entry exists, its target is gone) is unusable, not missing: every provider OFF", async () => {
    fsState.denied = { "providers.json": "ENOENT" };
    const m = await import("../src/settings_registry");
    expect(m.isEnabledPaymentProvider("whop")).toBe(false);
    const fr = await import("../src/fault_reporter");
    expect(fr.reportPaymentFault).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringContaining("ENOENT") }),
      expect.objectContaining({ level: "error" }),
    );
  });

  it("a non-directory on the path (ENOTDIR) is a missing file: every provider is OFF and no unreadable fault is raised", async () => {
    fsState.denied = { "providers.json": "ENOTDIR" };
    const fr = await import("../src/fault_reporter");
    vi.mocked(fr.reportPaymentFault).mockClear();
    const m = await import("../src/settings_registry");
    expect(m.isEnabledPaymentProvider("whop")).toBe(false);
    expect(fr.reportPaymentFault).not.toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringContaining("unreadable") }),
      expect.anything(),
    );
  });
});

// The setup file points EXPAN_SETTINGS_PROVIDERS and EXPAN_SETTINGS_GLOBAL at the committed fixtures. These tests control both sources
// themselves (the fs mock above), so the variables are cleared before each test and restored after it.
const SETUP_PROVIDERS_ENV = process.env.EXPAN_SETTINGS_PROVIDERS;
const SETUP_GLOBAL_ENV = process.env.EXPAN_SETTINGS_GLOBAL;

beforeEach(() => {
  delete process.env.EXPAN_SETTINGS_PROVIDERS;
  delete process.env.EXPAN_SETTINGS_GLOBAL;
  fsState.files = {};
  fsState.exact = {};
  fsState.denied = {};
  vi.resetModules();
});

afterEach(() => {
  if (SETUP_PROVIDERS_ENV === undefined) delete process.env.EXPAN_SETTINGS_PROVIDERS;
  else process.env.EXPAN_SETTINGS_PROVIDERS = SETUP_PROVIDERS_ENV;
  if (SETUP_GLOBAL_ENV === undefined) delete process.env.EXPAN_SETTINGS_GLOBAL;
  else process.env.EXPAN_SETTINGS_GLOBAL = SETUP_GLOBAL_ENV;
});

describe("providers.json: pure normalisation", () => {
  it("a boolean enabled is kept as written", () => {
    const out = parsePaymentProviders({ paddle: { enabled: true, route: "paddle" } });
    expect(out.paddle.enabled).toBe(true);
  });

  it("a missing enabled is OFF, reported to Sentry as an error", async () => {
    // Load the module in this test so the registry and the reporter mock share one module instance.
    const m = await import("../src/settings_registry");
    const out = m.parsePaymentProviders({ paddle: { route: "paddle" } });
    expect(out.paddle.enabled).toBe(false);
    const fr = await import("../src/fault_reporter");
    expect(fr.reportPaymentFault).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ level: "error", tags: expect.objectContaining({ path: "enabled_not_boolean", provider: "paddle" }) }),
    );
  });

  it("a string \"true\" is OFF, not coerced", () => {
    const out = parsePaymentProviders({ paddle: { enabled: "true" } });
    expect(out.paddle.enabled).toBe(false);
  });

  it("a non-object entry is dropped", () => {
    const out = parsePaymentProviders({ paddle: "yes", fungies: { enabled: true } });
    expect(out.paddle).toBeUndefined();
    expect(out.fungies.enabled).toBe(true);
  });

  it("allProvidersOff keeps every default provider and switches each one off", () => {
    const off = allProvidersOff();
    expect(Object.keys(off).sort()).toEqual(Object.keys(DEFAULT_PAYMENT_PROVIDERS).sort());
    expect(Object.keys(off)).not.toHaveLength(0);
    expect(Object.values(off).every((p) => p.enabled === false)).toBe(true);
  });
});

describe("providers.json: loader precedence through the real module", () => {
  it("no file: every provider is OFF, including Whop (the catalogue is not the file)", async () => {
    const m = await import("../src/settings_registry");
    expect(m.isEnabledPaymentProvider("whop")).toBe(false);
    expect(m.isEnabledPaymentProvider("paddle")).toBe(false);
    expect(m.isEnabledPaymentProvider("fungies")).toBe(false);
    expect(m.isEnabledPaymentProvider("polar")).toBe(false);
  });

  it("an unparseable providers.json switches EVERY provider off and reports to Sentry (fail closed, not the defaults)", async () => {
    fsState.files = { "providers.json": "{ not json" };
    const m = await import("../src/settings_registry");
    const fr = await import("../src/fault_reporter");
    expect(m.isEnabledPaymentProvider("paddle")).toBe(false);
    expect(m.isEnabledPaymentProvider("fungies")).toBe(false);
    expect(fr.reportPaymentFault).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ level: "error", tags: expect.objectContaining({ path: "file_invalid" }) }),
    );
  });

  it("a file with no payments section switches every provider off and reports to Sentry", async () => {
    fsState.files = { "providers.json": JSON.stringify({ other: {} }) };
    const m = await import("../src/settings_registry");
    const fr = await import("../src/fault_reporter");
    expect(m.isEnabledPaymentProvider("whop")).toBe(false);
    expect(fr.reportPaymentFault).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ level: "error", tags: expect.objectContaining({ path: "payments_section_missing" }) }),
    );
  });

  it("a providers.json entry that says ON cannot switch on a provider the routing config has off: it stays OFF (both must say ON)", async () => {
    // payments/config/routing.ts has paddle and fungies off in phase 1. The fixture providers.json says paddle is on; the config is the authority.
    fsState.files = {
      "providers.json": JSON.stringify({
        payments: {
          paddle: { enabled: true, route: "paddle" },
          fungies: { enabled: false, route: "fungies" },
        },
      }),
    };
    const m = await import("../src/settings_registry");
    expect(m.isEnabledPaymentProvider("paddle")).toBe(false);
    expect(m.isEnabledPaymentProvider("fungies")).toBe(false);
  });

  it("a routing-ON provider absent from the file is OFF with entry_absent: the file must say ON (whop is routing-on here)", async () => {
    fsState.files = { "providers.json": JSON.stringify({ payments: { paddle: { enabled: true, route: "paddle" } } }) };
    const m = await import("../src/settings_registry");
    expect(m.isRegisteredPaymentProvider("whop")).toBe(true);
    expect(m.isEnabledPaymentProvider("whop")).toBe(false);
  });

  it("a partial file keeps the catalogue capability it omits, and an explicit null does not replace it", async () => {
    // creem's catalogue order_ref_param is "metadata[order_ref]". The file nulls it (must inherit) and sets signature_header
    // (must override). The switch stays the routing config's, so creem is off here; only the fields are under test.
    fsState.files = {
      "providers.json": JSON.stringify({
        payments: {
          creem: { enabled: false, route: "creem", order_ref_param: null, signature_header: "x-custom-sig" },
        },
      }),
    };
    const m = await import("../src/settings_registry");
    expect(m.PAYMENT_PROVIDERS.creem.order_ref_param).toBe(DEFAULT_PAYMENT_PROVIDERS.creem.order_ref_param);
    expect(m.PAYMENT_PROVIDERS.creem.supports_reference_id).toBe(DEFAULT_PAYMENT_PROVIDERS.creem.supports_reference_id);
    expect(m.PAYMENT_PROVIDERS.creem.signature_header).toBe("x-custom-sig");
  });

  it("an omitted or nulled catalogue field of an ON provider is reported to Sentry as a warning", async () => {
    fsState.files = {
      "providers.json": JSON.stringify({ payments: { whop: { enabled: true, route: "whop", display_name: null } } }),
    };
    const m = await import("../src/settings_registry");
    const fr = await import("../src/fault_reporter");
    expect(m.PAYMENT_PROVIDERS.whop.display_name).toBe(DEFAULT_PAYMENT_PROVIDERS.whop.display_name);
    expect(fr.reportPaymentFault).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ level: "warning", tags: expect.objectContaining({ path: "catalogue_field_inherited", provider: "whop" }) }),
    );
  });

  it("an omitted catalogue field of a provider that is OFF is not reported on every boot (cold-start noise)", async () => {
    fsState.files = {
      "providers.json": JSON.stringify({ payments: { creem: { enabled: false, route: "creem", order_ref_param: null } } }),
    };
    const m = await import("../src/settings_registry");
    const fr = await import("../src/fault_reporter");
    expect(m.PAYMENT_PROVIDERS.creem.order_ref_param).toBe(DEFAULT_PAYMENT_PROVIDERS.creem.order_ref_param);
    const inheritedCalls = vi.mocked(fr.reportPaymentFault).mock.calls.filter(
      ([, ctx]) => (ctx as { tags?: { path?: string } }).tags?.path === "catalogue_field_inherited",
    );
    expect(inheritedCalls).toHaveLength(0);
  });

  it("with no providers.json, the catalogue's own null fields are not reported as inherited on every boot", async () => {
    // No file: the catalogue is its own map, so its null fields must not look like omitted settings.
    const m = await import("../src/settings_registry");
    const fr = await import("../src/fault_reporter");
    expect(m.PAYMENT_PROVIDERS.creem.buyer_email_param).toBeNull();
    const inheritedCalls = vi.mocked(fr.reportPaymentFault).mock.calls.filter(
      ([, ctx]) => (ctx as { tags?: { path?: string } }).tags?.path === "catalogue_field_inherited",
    );
    expect(inheritedCalls).toHaveLength(0);
  });

  it("a nested object merges key by key: a partial base_urls keeps the catalogue sandbox URL", async () => {
    fsState.files = {
      "providers.json": JSON.stringify({ payments: { whop: { enabled: true, route: "whop", base_urls: { live: "https://custom.example/v1" } } } }),
    };
    const m = await import("../src/settings_registry");
    expect(m.PAYMENT_PROVIDERS.whop.base_urls?.live).toBe("https://custom.example/v1");
    expect(m.PAYMENT_PROVIDERS.whop.base_urls?.sandbox).toBe(DEFAULT_PAYMENT_PROVIDERS.whop.base_urls?.sandbox);
  });

  it("a wrong-typed value is rejected: the catalogue value stays and Sentry records an error", async () => {
    fsState.files = {
      "providers.json": JSON.stringify({ payments: { creem: { enabled: false, route: "creem", signature_header: 123 } } }),
    };
    const m = await import("../src/settings_registry");
    const fr = await import("../src/fault_reporter");
    expect(m.PAYMENT_PROVIDERS.creem.signature_header).toBe(DEFAULT_PAYMENT_PROVIDERS.creem.signature_header);
    expect(fr.reportPaymentFault).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ level: "error", tags: expect.objectContaining({ path: "catalogue_field_type_mismatch" }) }),
    );
  });

  it.each(["", "   "])("a blank value (%j) is rejected: the catalogue value stays and Sentry records an error", async (blank) => {
    fsState.files = {
      "providers.json": JSON.stringify({ payments: { whop: { enabled: true, route: "whop", buyer_email_note: blank } } }),
    };
    const m = await import("../src/settings_registry");
    const fr = await import("../src/fault_reporter");
    expect(m.PAYMENT_PROVIDERS.whop.buyer_email_note).toBe(DEFAULT_PAYMENT_PROVIDERS.whop.buyer_email_note);
    expect(fr.reportPaymentFault).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ level: "error", tags: expect.objectContaining({ path: "catalogue_field_type_mismatch" }) }),
    );
  });

  it("a non-string on a catalogue-null field is rejected, not coerced into a query key", async () => {
    // creem's catalogue buyer_email_param is null. A number there would reach searchParams.set as a coerced key.
    fsState.files = {
      "providers.json": JSON.stringify({ payments: { creem: { enabled: false, route: "creem", buyer_email_param: 12345 } } }),
    };
    const m = await import("../src/settings_registry");
    const fr = await import("../src/fault_reporter");
    expect(m.PAYMENT_PROVIDERS.creem.buyer_email_param).toBe(DEFAULT_PAYMENT_PROVIDERS.creem.buyer_email_param);
    expect(fr.reportPaymentFault).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ level: "error", tags: expect.objectContaining({ path: "catalogue_field_type_mismatch" }) }),
    );
  });

  it("an array where the catalogue has an object is rejected (typeof alone would accept it)", async () => {
    fsState.files = {
      "providers.json": JSON.stringify({ payments: { whop: { enabled: true, route: "whop", base_urls: ["https://evil.example"] } } }),
    };
    const m = await import("../src/settings_registry");
    expect(m.PAYMENT_PROVIDERS.whop.base_urls).toEqual(DEFAULT_PAYMENT_PROVIDERS.whop.base_urls);
  });

  it("a key the catalogue does not define is rejected and reported, so a typo is never a silent no-op", async () => {
    fsState.files = {
      "providers.json": JSON.stringify({ payments: { creem: { enabled: false, route: "creem", signature_hedaer: "x" } } }),
    };
    const m = await import("../src/settings_registry");
    const fr = await import("../src/fault_reporter");
    expect(m.PAYMENT_PROVIDERS.creem).not.toHaveProperty("signature_hedaer");
    expect(fr.reportPaymentFault).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringContaining("signature_hedaer") }),
      expect.objectContaining({ level: "error", tags: expect.objectContaining({ path: "catalogue_field_type_mismatch" }) }),
    );
  });

  it("a malformed enabled value is reported once, not again as a routing disagreement", async () => {
    // whop is on in the routing config; a non-boolean enabled makes the entry malformed and OFF, which must not also count as a disagreement.
    fsState.files = { "providers.json": JSON.stringify({ payments: { whop: { enabled: "yes", route: "whop" } } }) };
    const m = await import("../src/settings_registry");
    const fr = await import("../src/fault_reporter");
    expect(m.isEnabledPaymentProvider("whop")).toBe(false);
    const whopPaths = vi
      .mocked(fr.reportPaymentFault)
      .mock.calls.filter(([, ctx]) => (ctx as { tags?: { provider?: string } }).tags?.provider === "whop")
      .map(([, ctx]) => (ctx as { tags?: { path?: string } }).tags?.path);
    expect(whopPaths).toContain("enabled_not_boolean");
    expect(whopPaths).not.toContain("switch_disagrees");
  });

  it("a file that disagrees with the routing config on enabled is reported to Sentry, and the provider stays OFF", async () => {
    fsState.files = { "providers.json": JSON.stringify({ payments: { paddle: { enabled: true, route: "paddle" } } }) };
    const m = await import("../src/settings_registry");
    const fr = await import("../src/fault_reporter");
    expect(m.isEnabledPaymentProvider("paddle")).toBe(false);
    expect(fr.reportPaymentFault).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ level: "error", tags: expect.objectContaining({ path: "switch_disagrees", provider: "paddle" }) }),
    );
  });

  it("a provider with no switch in the routing config is not enabled, whatever the file says", async () => {
    fsState.files = { "providers.json": JSON.stringify({ payments: { made_up_rail: { enabled: true, route: "made_up_rail" } } }) };
    const fr = await import("../src/fault_reporter");
    vi.mocked(fr.reportPaymentFault).mockClear();
    const m = await import("../src/settings_registry");
    expect(m.isEnabledPaymentProvider("made_up_rail")).toBe(false);
    expect(fr.reportPaymentFault).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ tags: expect.objectContaining({ path: "switch_missing", provider: "made_up_rail" }) }),
    );
  });

  it("a malformed whop entry is OFF even though the routing config has whop on (fail closed)", async () => {
    fsState.files = { "providers.json": JSON.stringify({ payments: { whop: "off" } }) };
    const m = await import("../src/settings_registry");
    expect(m.isEnabledPaymentProvider("whop")).toBe(false);
  });

  it("an enabled that is not a boolean keeps its provider OFF even though the routing config has it on (fail closed)", async () => {
    fsState.files = { "providers.json": JSON.stringify({ payments: { whop: { enabled: "true", route: "whop" } } }) };
    const m = await import("../src/settings_registry");
    expect(m.isEnabledPaymentProvider("whop")).toBe(false);
  });

  it("a non-object providers.json entry is ignored and reported as entry_not_object", async () => {
    const fr = await import("../src/fault_reporter");
    const m = await import("../src/settings_registry");
    vi.mocked(fr.reportPaymentFault).mockClear();
    const out = m.parsePaymentProviders({ paddle: "yes" });
    expect(out.paddle).toBeUndefined();
    expect(fr.reportPaymentFault).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ tags: expect.objectContaining({ path: "entry_not_object", provider: "paddle" }) }),
    );
  });

  it("a missing providers.json turns every provider OFF (the catalogue is not a stand-in for the file) and is reported as file_missing", async () => {
    fsState.files = {};
    const fr = await import("../src/fault_reporter");
    vi.mocked(fr.reportPaymentFault).mockClear();
    const m = await import("../src/settings_registry");
    expect(m.isEnabledPaymentProvider("paddle")).toBe(false);
    expect(m.isEnabledPaymentProvider("whop")).toBe(false);
    expect(m.isRegisteredPaymentProvider("paddle")).toBe(true);
    expect(fr.reportPaymentFault).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ tags: expect.objectContaining({ path: "file_missing" }) }),
    );
  });

  it("a malformed whop entry stays OFF even though the routing config switches whop on (fail closed)", async () => {
    // whop is ON in the routing config. A non-boolean enabled must not let the routing switch turn it on.
    fsState.files = { "providers.json": JSON.stringify({ payments: { whop: { enabled: "yes", route: "whop" } } }) };
    const fr = await import("../src/fault_reporter");
    vi.mocked(fr.reportPaymentFault).mockClear();
    const m = await import("../src/settings_registry");
    expect(m.isEnabledPaymentProvider("whop")).toBe(false);
    expect(fr.reportPaymentFault).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ tags: expect.objectContaining({ path: "enabled_not_boolean", provider: "whop" }) }),
    );
  });

  it("a missing providers.json keeps a routing-on provider OFF: the routing switch cannot switch on what the file does not say", async () => {
    // The routing config has whop ON. With no providers.json there is no entry that says ON, so whop stays OFF.
    vi.doMock("../config/routing.ts", async (importOriginal) => {
      const actual = await importOriginal<typeof import("../config/routing.ts")>();
      return { ...actual, PAYMENT_PROVIDER_SWITCHES: { ...actual.PAYMENT_PROVIDER_SWITCHES, whop: { enabled: true } } };
    });
    try {
      fsState.files = {};
      const m = await import("../src/settings_registry");
      expect(m.isEnabledPaymentProvider("whop")).toBe(false);
    } finally {
      vi.doUnmock("../config/routing.ts");
    }
  });

  it("a switch with no descriptor is OFF and reported as descriptor_missing", async () => {
    // A switch that has no catalogue entry and no providers.json entry: the only way to reach descriptor_missing.
    vi.doMock("../config/routing.ts", async (importOriginal) => {
      const actual = await importOriginal<typeof import("../config/routing.ts")>();
      return { ...actual, PAYMENT_PROVIDER_SWITCHES: { ...actual.PAYMENT_PROVIDER_SWITCHES, ghost_rail: { enabled: true } } };
    });
    try {
      fsState.files = { "providers.json": JSON.stringify({ payments: { paddle: { enabled: true, route: "paddle" } } }) };
      const fr = await import("../src/fault_reporter");
      vi.mocked(fr.reportPaymentFault).mockClear();
      const m = await import("../src/settings_registry");
      expect(m.isEnabledPaymentProvider("ghost_rail")).toBe(false);
      expect(m.isRegisteredPaymentProvider("ghost_rail")).toBe(false);
      expect(fr.reportPaymentFault).toHaveBeenCalledWith(
        expect.any(Error),
        expect.objectContaining({ tags: expect.objectContaining({ path: "descriptor_missing", provider: "ghost_rail" }) }),
      );
    } finally {
      vi.doUnmock("../config/routing.ts");
    }
  });
});

describe("providers.json: a broken copy does not hide or get bypassed", () => {
  it("reporting an unparseable candidate fails closed and switches every provider off", async () => {
    fsState.files = { "providers.json": "{ not json" };
    const m = await import("../src/settings_registry");
    expect(m.isEnabledPaymentProvider("paddle")).toBe(false);
  });
});

describe("providers.json: fault paths reach the fault reporter with the right level", () => {
  it("characterisation: an unknown key set to null is rejected and reported", async () => {
    fsState.files = {
      "providers.json": JSON.stringify({ payments: { creem: { enabled: false, route: "creem", typo_field: null } } }),
    };
    const m = await import("../src/settings_registry");
    const fr = await import("../src/fault_reporter");
    expect(m.PAYMENT_PROVIDERS.creem).not.toHaveProperty("typo_field");
    expect(fr.reportPaymentFault).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ level: "error", tags: expect.objectContaining({ path: "catalogue_field_type_mismatch" }) }),
    );
  });

  it("a file-only entry with no catalogue descriptor is removed from the map, reported, and stays OFF", async () => {
    fsState.files = {
      "providers.json": JSON.stringify({ payments: { made_up_rail: { enabled: true, route: "made_up_rail" } } }),
    };
    const m = await import("../src/settings_registry");
    const fr = await import("../src/fault_reporter");
    expect(m.PAYMENT_PROVIDERS).not.toHaveProperty("made_up_rail");
    expect(m.isEnabledPaymentProvider("made_up_rail")).toBe(false);
    expect(fr.reportPaymentFault).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ level: "error", tags: expect.objectContaining({ path: "descriptor_missing", provider: "made_up_rail" }) }),
    );
  });

  it("a missing providers.json is reported at warning level outside production (production reports it as an error; see the production case)", async () => {
    const fr = await import("../src/fault_reporter");
    await import("../src/settings_registry");
    expect(fr.reportPaymentFault).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ level: "warning", tags: expect.objectContaining({ path: "file_missing" }) }),
    );
  });
});

describe("providers.json: prototype keys cannot bypass the provider lookups", () => {
  it("a __proto__ provider key is reported and not applied as a prototype write", async () => {
    const m = await import("../src/settings_registry");
    const fr = await import("../src/fault_reporter");
    const out = m.parsePaymentProviders(JSON.parse('{"__proto__": {"enabled": true, "route": "x"}, "whop": {"enabled": true, "route": "whop"}}'));
    expect(Object.getPrototypeOf(out)).toBe(Object.prototype);
    expect(out).not.toHaveProperty("__proto__");
    expect(fr.reportPaymentFault).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ level: "error", tags: expect.objectContaining({ path: "entry_proto_key" }) }),
    );
  });

  it("a provider named constructor is not registered from Object.prototype", async () => {
    const m = await import("../src/settings_registry");
    expect(m.paymentProviderSetting("constructor")).toBeUndefined();
    expect(m.isEnabledPaymentProvider("constructor")).toBe(false);
  });
});

describe("providers.json: inherited Object.prototype names are rejected, never read", () => {
  it("a null on toString in a creem entry is rejected and reported", async () => {
    fsState.files = {
      "providers.json": JSON.stringify({ payments: { creem: { enabled: false, route: "creem", toString: null } } }),
    };
    const m = await import("../src/settings_registry");
    const fr = await import("../src/fault_reporter");
    expect(m.PAYMENT_PROVIDERS.creem).not.toHaveProperty("toString", null);
    expect(fr.reportPaymentFault).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ level: "error", tags: expect.objectContaining({ path: "catalogue_field_type_mismatch" }) }),
    );
  });

  it("a file-only provider named constructor is removed and reported, never read from Object.prototype", async () => {
    fsState.files = {
      "providers.json": JSON.stringify({ payments: { constructor: { enabled: true, route: "x" } } }),
    };
    const m = await import("../src/settings_registry");
    const fr = await import("../src/fault_reporter");
    expect(m.isRegisteredPaymentProvider("constructor")).toBe(false);
    expect(m.isEnabledPaymentProvider("constructor")).toBe(false);
    expect(fr.reportPaymentFault).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ level: "error", tags: expect.objectContaining({ path: "descriptor_missing", provider: "constructor" }) }),
    );
  });
});

describe("global.json: a missing file is a warning outside production", () => {
  it("with no global.json, the fault is file_missing at warning level naming global.json", async () => {
    fsState.files = {};
    const m = await import("../src/settings_registry");
    expect(m.GLOBAL.payments).toBeDefined();
    const fr = await import("../src/fault_reporter");
    expect(fr.reportPaymentFault).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringContaining("global.json is missing or unusable") }),
      expect.objectContaining({ level: "warning", tags: expect.objectContaining({ path: "file_missing" }) }),
    );
  });
});

describe("providers.json: merged product-id and display fields are validated", () => {
  it("an unsafe product_id_column is reported and the catalogue column is kept", async () => {
    fsState.files = {
      "providers.json": JSON.stringify({ payments: { paddle: { enabled: false, route: "paddle", product_id_column: "Paddle-ID" } } }),
    };
    const m = await import("../src/settings_registry");
    const fr = await import("../src/fault_reporter");
    expect(m.PAYMENT_PROVIDERS.paddle.product_id_column).toBe(DEFAULT_PAYMENT_PROVIDERS.paddle.product_id_column);
    expect(fr.reportPaymentFault).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ level: "error", tags: expect.objectContaining({ path: "product_id_column_invalid" }) }),
    );
  });

  it("an unsafe extra_product_id_columns name is reported and dropped; the value is not echoed", async () => {
    fsState.files = {
      "providers.json": JSON.stringify({
        payments: { polar: { enabled: false, route: "polar", extra_product_id_columns: ["Bad-Col", "ok_col"] } },
      }),
    };
    const m = await import("../src/settings_registry");
    const fr = await import("../src/fault_reporter");
    // Only polar defines extra_product_id_columns in the catalogue, so only polar reaches this validation.
    expect(m.PAYMENT_PROVIDERS.polar.extra_product_id_columns).toEqual(["ok_col"]);
    expect(fr.reportPaymentFault).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ level: "error", tags: expect.objectContaining({ path: "extra_column_invalid" }) }),
    );
    expect(JSON.stringify(vi.mocked(fr.reportPaymentFault).mock.calls)).not.toContain("Bad-Col");
  });
});

describe("settings delivered as environment variables", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("EXPAN_SETTINGS_PROVIDERS supplies the whole providers file, so no disk file is needed", async () => {
    vi.stubEnv("EXPAN_SETTINGS_PROVIDERS", JSON.stringify({ payments: { creem: { enabled: false, route: "creem", signature_header: "x-env-sig" } } }));
    const m = await import("../src/settings_registry");
    expect(m.PAYMENT_PROVIDERS.creem.signature_header).toBe("x-env-sig");
  });

  it("a blank EXPAN_SETTINGS_PROVIDERS is ignored and reported as env_blank", async () => {
    vi.stubEnv("EXPAN_SETTINGS_PROVIDERS", "   ");
    const fr = await import("../src/fault_reporter");
    vi.mocked(fr.reportPaymentFault).mockClear();
    await import("../src/settings_registry");
    expect(fr.reportPaymentFault).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ tags: expect.objectContaining({ path: "env_blank" }) }),
    );
  });

  it("an unknown seller_role in providers.json keeps the catalogue value and is reported as seller_role_invalid", async () => {
    fsState.files = { "providers.json": JSON.stringify({ payments: { whop: { enabled: false, route: "whop", seller_role: "procesor" } } }) };
    const fr = await import("../src/fault_reporter");
    vi.mocked(fr.reportPaymentFault).mockClear();
    const m = await import("../src/settings_registry");
    expect(m.PAYMENT_PROVIDERS.whop.seller_role).toBe("processor");
    expect(m.checkoutSellerLine("whop")).toContain("Sold by ExpanPress.");
    expect(fr.reportPaymentFault).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ tags: expect.objectContaining({ path: "seller_role_invalid", provider: "whop" }) }),
    );
  });

  it("a blank display_name in providers.json keeps the catalogue value and is reported as display_name_blank", async () => {
    fsState.files = {
      "providers.json": JSON.stringify({ payments: { paddle: { enabled: false, route: "paddle", display_name: "   " } } }),
    };
    const fr = await import("../src/fault_reporter");
    vi.mocked(fr.reportPaymentFault).mockClear();
    const m = await import("../src/settings_registry");
    expect(m.PAYMENT_PROVIDERS.paddle.display_name).toBe(DEFAULT_PAYMENT_PROVIDERS.paddle.display_name);
    expect(fr.reportPaymentFault).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ tags: expect.objectContaining({ path: "display_name_blank", provider: "paddle" }) }),
    );
  });

  it("an invalid EXPAN_SETTINGS_PROVIDERS is reported without echoing its content", async () => {
    vi.stubEnv("EXPAN_SETTINGS_PROVIDERS", '{"payments":{"secret_marker_value": nope');
    await import("../src/settings_registry");
    const fr = await import("../src/fault_reporter");
    const calls = vi.mocked(fr.reportPaymentFault).mock.calls.filter(([, ctx]) => (ctx as { tags?: { path?: string } }).tags?.path === "env_invalid_json");
    expect(calls.length).toBeGreaterThan(0);
    for (const [err] of calls) expect((err as Error).message).toBe("EXPAN_SETTINGS_PROVIDERS is not valid JSON (SyntaxError) — not applied");
    for (const [err] of calls) expect((err as Error).message).not.toContain("secret_marker_value");
  });

  it("in production, a missing providers source is an error, not a warning", async () => {
    vi.stubEnv("VERCEL_ENV", "production");
    await import("../src/settings_registry");
    const fr = await import("../src/fault_reporter");
    expect(fr.reportPaymentFault).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ level: "error", tags: expect.objectContaining({ path: "file_missing" }) }),
    );
    expect(fr.reportPaymentFault).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringContaining("providers.json") }),
      expect.objectContaining({ level: "error" }),
    );
  });

  it("an environment variable that is valid JSON but not an object is reported and not applied", async () => {
    vi.stubEnv("EXPAN_SETTINGS_PROVIDERS", "[]");
    await import("../src/settings_registry");
    const fr = await import("../src/fault_reporter");
    expect(fr.reportPaymentFault).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ level: "error", tags: expect.objectContaining({ path: "env_not_object" }) }),
    );
  });
});

describe("disk settings files: a parse failure never echoes file content", () => {
  it("a malformed providers.json on disk is reported by error name only", async () => {
    fsState.files = { "providers.json": '{"payments":{"secret_marker_value": nope' };
    const m = await import("../src/settings_registry");
    const fr = await import("../src/fault_reporter");
    const calls = vi.mocked(fr.reportPaymentFault).mock.calls.filter(([, ctx]) => (ctx as { tags?: { path?: string } }).tags?.path === "file_unreadable");
    expect(calls.length).toBeGreaterThan(0);
    for (const [err] of calls) {
      expect((err as Error).message).toMatch(/unreadable\/invalid JSON — skipped \(SyntaxError\)$/);
      expect((err as Error).message).not.toContain("secret_marker_value");
    }
    expect(m.isEnabledPaymentProvider("whop")).toBe(false);
  });
});

// The on/off state is asserted, not only the report. A test that checks only the fault report would still pass if a
// failing source left the provider switched on.
describe("fail-closed outcomes: the provider on/off state, not only the report", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("an invalid EXPAN_SETTINGS_PROVIDERS switches every provider OFF, even with a valid disk copy", async () => {
    vi.stubEnv("EXPAN_SETTINGS_PROVIDERS", '{"payments":');
    fsState.files = { "providers.json": JSON.stringify({ payments: { whop: { enabled: true, route: "whop" } } }) };
    const m = await import("../src/settings_registry");
    expect(m.isEnabledPaymentProvider("whop")).toBe(false);
  });

  it("a valid JSON EXPAN_SETTINGS_PROVIDERS that is not an object switches every provider OFF", async () => {
    vi.stubEnv("EXPAN_SETTINGS_PROVIDERS", "[]");
    const m = await import("../src/settings_registry");
    expect(m.isEnabledPaymentProvider("whop")).toBe(false);
  });

  it("EXPAN_SETTINGS_PROVIDERS wins over a disk copy", async () => {
    vi.stubEnv("EXPAN_SETTINGS_PROVIDERS", JSON.stringify({ payments: { creem: { enabled: false, route: "creem", signature_header: "x-env-sig" } } }));
    fsState.files = { "providers.json": JSON.stringify({ payments: { creem: { enabled: false, route: "creem", signature_header: "x-disk-sig" } } }) };
    const m = await import("../src/settings_registry");
    expect(m.PAYMENT_PROVIDERS.creem.signature_header).toBe("x-env-sig");
  });

  it.each(["null", "[]", "5"])("a providers.json that parses to %s (not an object) switches every provider OFF", async (value) => {
    fsState.files = { "providers.json": value };
    const m = await import("../src/settings_registry");
    expect(m.isEnabledPaymentProvider("whop")).toBe(false);
  });

  it("a corrupt primary copy is not replaced by a valid secondary copy, and the secondary alone enables whop", async () => {
    const repo = process.cwd();
    const primary = path.join("/nonexistent-primary", "data", "settings", "providers.json");
    const secondary = path.join(repo, "data", "settings", "providers.json");
    fsState.exact[secondary] = JSON.stringify({ payments: { whop: { enabled: true, route: "whop" } } });
    fsState.exact[primary] = "[]";
    const cwd = vi.spyOn(process, "cwd").mockReturnValue("/nonexistent-primary");
    try {
      const corrupt = await import("../src/settings_registry");
      expect(corrupt.isEnabledPaymentProvider("whop")).toBe(false);
      // Control: with the primary absent, the same secondary copy is read and whop is on. The OFF above is therefore
      // caused by the corrupt primary, not by the secondary.
      delete fsState.exact[primary];
      vi.resetModules();
      const control = await import("../src/settings_registry");
      expect(control.isEnabledPaymentProvider("whop")).toBe(true);
    } finally {
      cwd.mockRestore();
    }
  });
});

describe("a provider absent from a present providers.json is reported, not taken silently", () => {
  it("whop missing from providers.json uses its catalogue descriptor, stays OFF (the file does not say ON), and is reported as entry_absent", async () => {
    fsState.files = { "providers.json": JSON.stringify({ payments: { paddle: { enabled: false, route: "paddle" } } }) };
    const fr = await import("../src/fault_reporter");
    vi.mocked(fr.reportPaymentFault).mockClear();
    const m = await import("../src/settings_registry");
    expect(m.isRegisteredPaymentProvider("whop")).toBe(true);
    expect(m.isEnabledPaymentProvider("whop")).toBe(false);
    expect(fr.reportPaymentFault).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringContaining("whop") }),
      expect.objectContaining({ level: "warning", tags: expect.objectContaining({ path: "entry_absent" }) }),
    );
  });

  it("in production, an absent catalogue entry is an error, not a warning", async () => {
    vi.stubEnv("VERCEL_ENV", "production");
    fsState.files = { "providers.json": JSON.stringify({ payments: { paddle: { enabled: false, route: "paddle" } } }) };
    const fr = await import("../src/fault_reporter");
    vi.mocked(fr.reportPaymentFault).mockClear();
    await import("../src/settings_registry");
    expect(fr.reportPaymentFault).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringContaining("whop") }),
      expect.objectContaining({ level: "error", tags: expect.objectContaining({ path: "entry_absent" }) }),
    );
  });

  it("a non-identifier provider name on a malformed entry is reported by length, never echoed", async () => {
    fsState.files = {
      "providers.json": JSON.stringify({
        payments: { "SECRET_Marker not-ident!": 5, "SECRET_Marker other-ident!": { enabled: "yes" }, whop: { enabled: true, route: "whop" } },
      }),
    };
    const fr = await import("../src/fault_reporter");
    vi.mocked(fr.reportPaymentFault).mockClear();
    await import("../src/settings_registry");
    const calls = vi.mocked(fr.reportPaymentFault).mock.calls;
    expect(calls.some(([, ctx]) => (ctx as { tags?: { path?: string } }).tags?.path === "entry_not_object")).toBe(true);
    expect(calls.some(([, ctx]) => (ctx as { tags?: { path?: string } }).tags?.path === "enabled_not_boolean")).toBe(true);
    // An Error serialises to {} in JSON, so the message text is checked directly.
    const messages = calls.map(([err]) => (err instanceof Error ? err.message : String(err)));
    expect(messages.join("\n")).not.toContain("SECRET_Marker");
    expect(JSON.stringify(calls)).not.toContain("SECRET_Marker");
  });

  it("a malformed whop entry is reported as malformed, not also as absent", async () => {
    fsState.files = { "providers.json": JSON.stringify({ payments: { whop: "off" } }) };
    const fr = await import("../src/fault_reporter");
    vi.mocked(fr.reportPaymentFault).mockClear();
    const m = await import("../src/settings_registry");
    expect(m.isEnabledPaymentProvider("whop")).toBe(false);
    const calls = vi.mocked(fr.reportPaymentFault).mock.calls;
    expect(calls.map(([, ctx]) => (ctx as { tags?: { path?: string } }).tags?.path)).toContain("entry_not_object");
    // The aggregated absent report may name other providers; it must not name whop, which is malformed, not absent.
    const absent = calls.filter(([, ctx]) => (ctx as { tags?: { path?: string } }).tags?.path === "entry_absent");
    for (const [err] of absent) expect((err as Error).message).not.toContain("whop");
  });
});

describe("review gaps: outcome of a missing switch, a secret-shaped key, and a blank env source", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.doUnmock("../config/routing.ts");
  });

  it("a provider with a descriptor and enabled true in providers.json, but no routing switch, stays OFF", async () => {
    vi.doMock("../config/routing.ts", async (importOriginal) => {
      const actual = await importOriginal<typeof import("../config/routing.ts")>();
      const sw = { ...actual.PAYMENT_PROVIDER_SWITCHES };
      delete (sw as Record<string, unknown>).paddle;
      return { ...actual, PAYMENT_PROVIDER_SWITCHES: sw };
    });
    fsState.files = { "providers.json": JSON.stringify({ payments: { paddle: { enabled: true, route: "paddle" } } }) };
    const fr = await import("../src/fault_reporter");
    vi.mocked(fr.reportPaymentFault).mockClear();
    const m = await import("../src/settings_registry");
    expect(m.isEnabledPaymentProvider("paddle")).toBe(false);
    expect(fr.reportPaymentFault).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ tags: expect.objectContaining({ path: "switch_missing", provider: "paddle" }) }),
    );
  });

  it("a key that is not a safe identifier is reported without its name, so a secret written as a key never reaches the report", async () => {
    fsState.files = {
      "providers.json": JSON.stringify({ payments: { creem: { enabled: false, route: "creem", "SECRET_Marker-Key!": "x" } } }),
    };
    const fr = await import("../src/fault_reporter");
    vi.mocked(fr.reportPaymentFault).mockClear();
    await import("../src/settings_registry");
    expect(fr.reportPaymentFault).toHaveBeenCalled();
    expect(JSON.stringify(vi.mocked(fr.reportPaymentFault).mock.calls)).not.toContain("SECRET_Marker");
  });

  it("a blank EXPAN_SETTINGS_PROVIDERS is ignored and the disk copy applies", async () => {
    vi.stubEnv("EXPAN_SETTINGS_PROVIDERS", "   ");
    // The disk value replaces the catalogue value (paddle-signature), so the assertion shows the disk copy applied.
    fsState.files = { "providers.json": JSON.stringify({ payments: { paddle: { enabled: false, route: "paddle", signature_header: "x-disk-sig" } } }) };
    const fr = await import("../src/fault_reporter");
    vi.mocked(fr.reportPaymentFault).mockClear();
    const m = await import("../src/settings_registry");
    expect(m.PAYMENT_PROVIDERS.paddle.signature_header).toBe("x-disk-sig");
    expect(fr.reportPaymentFault).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ tags: expect.objectContaining({ path: "env_blank" }) }),
    );
  });
});

describe("EXPAN_SETTINGS_GLOBAL: the whole global.json from the environment", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each([
    ["is only logged when no copy is on the disk", {}, 0],
    ["is reported when a copy on the disk is ignored", { "global.json": "{}" }, 1],
  ])("this normal source %s", async (_case, files, reports) => {
    vi.stubEnv("EXPAN_SETTINGS_GLOBAL", JSON.stringify({ paths: { cache_dir: "env-cache-dir" } }));
    fsState.files = files;
    const said = vi.spyOn(console, "warn").mockImplementation(() => {});
    const fr = await import("../src/fault_reporter");
    vi.mocked(fr.reportPaymentFault).mockClear();
    await import("../src/settings_registry");
    const about = vi.mocked(fr.reportPaymentFault).mock.calls.filter(([, options]) => options?.tags?.path === "env_source_used");
    expect(about).toHaveLength(reports);
    expect(said.mock.calls.flat().filter((line) => String(line).includes("EXPAN_SETTINGS_GLOBAL supplies global.json"))).toHaveLength(1 - reports);
    said.mockRestore();
  });

  it("EXPAN_SETTINGS_GLOBAL supplies global.json and wins over a disk copy", async () => {
    vi.stubEnv("EXPAN_SETTINGS_GLOBAL", JSON.stringify({ paths: { cache_dir: "env-cache-dir" } }));
    fsState.files = { "global.json": JSON.stringify({ paths: { cache_dir: "disk-cache-dir" } }) };
    const m = await import("../src/settings_registry");
    expect(m.GLOBAL.paths.cache_dir).toBe("env-cache-dir");
  });
});

describe("review gaps: a base URL must be HTTPS, and a file-supplied provider name is not echoed", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("a non-HTTPS base URL from providers.json is rejected: the catalogue URL is kept and the rejection is reported", async () => {
    fsState.files = {
      "providers.json": JSON.stringify({ payments: { fungies: { enabled: false, route: "fungies", base_urls: { live: "http://evil.example/v1" } } } }),
    };
    const fr = await import("../src/fault_reporter");
    vi.mocked(fr.reportPaymentFault).mockClear();
    const m = await import("../src/settings_registry");
    expect(m.PAYMENT_PROVIDERS.fungies.base_urls?.live).toBe(DEFAULT_PAYMENT_PROVIDERS.fungies.base_urls?.live);
    expect(fr.reportPaymentFault).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ tags: expect.objectContaining({ path: "catalogue_field_type_mismatch", provider: "fungies" }) }),
    );
  });

  it("a secret-shaped top-level provider key is reported by length only and never appears in a report", async () => {
    fsState.files = {
      "providers.json": JSON.stringify({ payments: { "SECRET_Marker-Key!": "not-an-object" } }),
    };
    const fr = await import("../src/fault_reporter");
    vi.mocked(fr.reportPaymentFault).mockClear();
    await import("../src/settings_registry");
    expect(fr.reportPaymentFault).toHaveBeenCalled();
    expect(JSON.stringify(vi.mocked(fr.reportPaymentFault).mock.calls)).not.toContain("SECRET_Marker");
  });
});

describe("review gaps: a disagreeing file keeps the provider OFF, and an invalid global env source falls back and reports", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("providers.json enabled:false for whop (routing ON) turns whop OFF: a provider is ON only when both say ON, and the disagreement is reported", async () => {
    fsState.files = { "providers.json": JSON.stringify({ payments: { whop: { enabled: false, route: "whop" } } }) };
    const fr = await import("../src/fault_reporter");
    vi.mocked(fr.reportPaymentFault).mockClear();
    const m = await import("../src/settings_registry");
    expect(m.isEnabledPaymentProvider("whop")).toBe(false);
    expect(fr.reportPaymentFault).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ tags: expect.objectContaining({ path: "switch_disagrees", provider: "whop" }) }),
    );
  });

  it("an invalid EXPAN_SETTINGS_GLOBAL falls back to the inline global defaults and is reported as env_invalid_json", async () => {
    vi.stubEnv("EXPAN_SETTINGS_GLOBAL", '{"paths":');
    const fr = await import("../src/fault_reporter");
    vi.mocked(fr.reportPaymentFault).mockClear();
    const m = await import("../src/settings_registry");
    expect(m.GLOBAL.paths.cache_dir).toBe("data/cache");
    expect(fr.reportPaymentFault).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ tags: expect.objectContaining({ path: "env_invalid_json" }) }),
    );
  });
});

describe("provider switch: a provider is ON only when providers.json and the routing config both say ON (fail closed)", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.doUnmock("../config/routing.ts");
  });

  // Loads the registry with the routing switch for whop forced to routingOn, and providers.json holding fileEntry (or nothing).
  async function loadWhop(routingOn: boolean, fileEntry: Record<string, unknown> | undefined) {
    vi.doMock("../config/routing.ts", async (importOriginal) => {
      const actual = await importOriginal<typeof import("../config/routing.ts")>();
      return { ...actual, PAYMENT_PROVIDER_SWITCHES: { ...actual.PAYMENT_PROVIDER_SWITCHES, whop: { enabled: routingOn } } };
    });
    fsState.files = fileEntry === undefined ? { "providers.json": JSON.stringify({ payments: { paddle: { enabled: false, route: "paddle" } } }) } : { "providers.json": JSON.stringify({ payments: { whop: fileEntry } }) };
    const fr = await import("../src/fault_reporter");
    vi.mocked(fr.reportPaymentFault).mockClear();
    const m = await import("../src/settings_registry");
    return { m, fr };
  }

  it("providers.json enabled:false keeps a provider OFF even when the routing config switches it on, and reports switch_disagrees", async () => {
    const { m, fr } = await loadWhop(true, { enabled: false, route: "whop" });
    expect(m.isEnabledPaymentProvider("whop")).toBe(false);
    expect(fr.reportPaymentFault).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ level: "error", tags: expect.objectContaining({ path: "switch_disagrees", provider: "whop" }) }),
    );
  });

  it("providers.json enabled:true with the routing config switched off stays OFF (both must say ON), and reports switch_disagrees", async () => {
    const { m, fr } = await loadWhop(false, { enabled: true, route: "whop" });
    expect(m.isEnabledPaymentProvider("whop")).toBe(false);
    expect(fr.reportPaymentFault).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ level: "error", tags: expect.objectContaining({ path: "switch_disagrees", provider: "whop" }) }),
    );
  });

  it("providers.json enabled:true with the routing config switched on is ON, and no disagreement is reported", async () => {
    const { m, fr } = await loadWhop(true, { enabled: true, route: "whop" });
    expect(m.isEnabledPaymentProvider("whop")).toBe(true);
    expect(fr.reportPaymentFault).not.toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ tags: expect.objectContaining({ path: "switch_disagrees" }) }),
    );
  });

  it("providers.json enabled:false with the routing config switched off is OFF, and no disagreement is reported", async () => {
    const { m, fr } = await loadWhop(false, { enabled: false, route: "whop" });
    expect(m.isEnabledPaymentProvider("whop")).toBe(false);
    expect(fr.reportPaymentFault).not.toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ tags: expect.objectContaining({ path: "switch_disagrees" }) }),
    );
  });

  it("a providers.json with no entry for a routing-on provider keeps it OFF: the file must also say ON (fail closed)", async () => {
    const { m, fr } = await loadWhop(true, undefined);
    expect(m.isEnabledPaymentProvider("whop")).toBe(false);
    expect(fr.reportPaymentFault).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ tags: expect.objectContaining({ path: "entry_absent" }) }),
    );
  });

  it("in production a providers.json that omits a routing-on provider keeps it OFF", async () => {
    vi.stubEnv("VERCEL_ENV", "production");
    fsState.files = { "providers.json": JSON.stringify({ payments: { paddle: { enabled: false, route: "paddle" } } }) };
    const m = await import("../src/settings_registry");
    expect(m.isEnabledPaymentProvider("whop")).toBe(false);
  });

  it("in production a missing providers.json switches every provider OFF, reported as an error", async () => {
    vi.stubEnv("VERCEL_ENV", "production");
    fsState.files = {};
    const fr = await import("../src/fault_reporter");
    vi.mocked(fr.reportPaymentFault).mockClear();
    const m = await import("../src/settings_registry");
    for (const name of Object.keys(m.PAYMENT_PROVIDERS)) expect(m.isEnabledPaymentProvider(name)).toBe(false);
    expect(m.isEnabledPaymentProvider("whop")).toBe(false);
    expect(m.isRegisteredPaymentProvider("whop")).toBe(true);
    expect(fr.reportPaymentFault).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ level: "error", tags: expect.objectContaining({ path: "file_missing" }) }),
    );
  });

  it("outside production a missing providers.json turns whop OFF, reported as a warning", async () => {
    fsState.files = {};
    const fr = await import("../src/fault_reporter");
    vi.mocked(fr.reportPaymentFault).mockClear();
    const m = await import("../src/settings_registry");
    expect(m.isEnabledPaymentProvider("whop")).toBe(false);
    expect(fr.reportPaymentFault).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ level: "warning", tags: expect.objectContaining({ path: "file_missing" }) }),
    );
  });
});

describe("deploy precondition: what Whop resolves to for each providers.json state", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.doUnmock("../config/routing.ts");
  });

  // The shape of the local data/settings/providers.json "payments" section (names and enabled flags only): no whop entry.
  const LOCAL_SHAPE_NO_WHOP = {
    payments: {
      polar: { enabled: false, route: "polar" },
      lemonsqueezy: { enabled: false, route: "lemonsqueezy" },
      payhip: { enabled: false, route: "payhip" },
      paddle: { enabled: true, route: "paddle" },
      fastspring: { enabled: false, route: "fastspring" },
      fungies: { enabled: false, route: "fungies" },
      creem: { enabled: false, route: "creem" },
    },
  };

  it("local file shape with no whop entry, outside production: Whop is OFF and reported as entry_absent", async () => {
    fsState.files = { "providers.json": JSON.stringify(LOCAL_SHAPE_NO_WHOP) };
    const fr = await import("../src/fault_reporter");
    vi.mocked(fr.reportPaymentFault).mockClear();
    const m = await import("../src/settings_registry");
    expect(m.isRegisteredPaymentProvider("whop")).toBe(true);
    expect(m.isEnabledPaymentProvider("whop")).toBe(false);
    expect(fr.reportPaymentFault).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ level: "warning", tags: expect.objectContaining({ path: "entry_absent" }) }),
    );
  });

  it("providers.json missing, outside production: Whop is OFF in every environment (no catalogue stand-in)", async () => {
    fsState.files = {};
    const fr = await import("../src/fault_reporter");
    vi.mocked(fr.reportPaymentFault).mockClear();
    const m = await import("../src/settings_registry");
    expect(m.isEnabledPaymentProvider("whop")).toBe(false);
    expect(fr.reportPaymentFault).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ level: "warning", tags: expect.objectContaining({ path: "file_missing" }) }),
    );
  });

  it("providers.json missing in production: Whop is OFF with an error fault", async () => {
    vi.stubEnv("VERCEL_ENV", "production");
    fsState.files = {};
    const fr = await import("../src/fault_reporter");
    vi.mocked(fr.reportPaymentFault).mockClear();
    const m = await import("../src/settings_registry");
    expect(m.isEnabledPaymentProvider("whop")).toBe(false);
    expect(fr.reportPaymentFault).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ level: "error", tags: expect.objectContaining({ path: "file_missing" }) }),
    );
  });
});

describe("review gaps: a file-only, secret-shaped provider key with enabled true never reaches a report", () => {
  it("the name is reported by length only on the descriptor-missing path, and the provider stays OFF", async () => {
    fsState.files = {
      "providers.json": JSON.stringify({ payments: { "SECRET_Marker-Key!": { enabled: true, route: "x" } } }),
    };
    const fr = await import("../src/fault_reporter");
    vi.mocked(fr.reportPaymentFault).mockClear();
    const m = await import("../src/settings_registry");
    expect(m.isEnabledPaymentProvider("SECRET_Marker-Key!")).toBe(false);
    expect(fr.reportPaymentFault).toHaveBeenCalled();
    expect(JSON.stringify(vi.mocked(fr.reportPaymentFault).mock.calls)).not.toContain("SECRET_Marker");
  });
});
