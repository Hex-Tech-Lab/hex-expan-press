import { describe, it, expect, vi, beforeEach } from "vitest";

// Test-controlled view of data/settings: a map from file name to raw text. Any other path reads the real disk.
// denied: file name -> the error code its read fails with (EACCES, EIO, ENOTDIR).
const fsState = vi.hoisted(() => ({ files: {} as Record<string, string>, denied: {} as Record<string, string> }));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const find = (p: string) => Object.keys(fsState.files).find((k) => p.endsWith(`/${k}`));
  return {
    ...actual,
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
      const k = find(p);
      if (k !== undefined) return fsState.files[k];
      if (p.endsWith("/providers.json")) {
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
    const m = await import("../src/settings_registry");
    expect(m.isEnabledPaymentProvider("whop")).toBe(false);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining("unreadable/invalid JSON"), expect.stringContaining("EACCES"));
  });

  it("an I/O error (EIO) on providers.json switches every provider off and is not read as missing", async () => {
    fsState.denied = { "providers.json": "EIO" };
    const m = await import("../src/settings_registry");
    expect(m.isEnabledPaymentProvider("whop")).toBe(false);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining("unreadable/invalid JSON"), expect.stringContaining("EIO"));
  });

  it("a dangling providers.json (the entry exists, its target is gone) is unusable, not missing: every provider OFF", async () => {
    fsState.denied = { "providers.json": "ENOENT" };
    const m = await import("../src/settings_registry");
    expect(m.isEnabledPaymentProvider("whop")).toBe(false);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining("unreadable/invalid JSON"), expect.stringContaining("ENOENT"));
  });

  it("a non-directory on the path (ENOTDIR) is a missing file: the routing switches apply and no unreadable fault is raised", async () => {
    fsState.denied = { "providers.json": "ENOTDIR" };
    const m = await import("../src/settings_registry");
    expect(m.isEnabledPaymentProvider("whop")).toBe(true);
    expect(console.error).not.toHaveBeenCalledWith(expect.stringContaining("unreadable/invalid JSON"), expect.anything());
  });
});

beforeEach(() => {
  fsState.files = {};
  fsState.denied = {};
  vi.resetModules();
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

// Test world only: the real reporter still runs (console output is kept); the wrapper lets the tests assert the path tags.
vi.mock("../src/fault_reporter", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/fault_reporter")>();
  return { ...actual, reportPaymentFault: vi.fn(actual.reportPaymentFault) };
});
import { reportPaymentFault } from "../src/fault_reporter";

describe("providers.json: pure normalisation", () => {
  it("a boolean enabled is kept as written", () => {
    const out = parsePaymentProviders({ paddle: { enabled: true, route: "paddle" } });
    expect(out.paddle.enabled).toBe(true);
  });

  it("a missing enabled is OFF, with a warning", () => {
    vi.mocked(reportPaymentFault).mockClear();
    const out = parsePaymentProviders({ paddle: { route: "paddle" } });
    expect(out.paddle.enabled).toBe(false);
    expect(console.error).toHaveBeenCalled();
    expect(reportPaymentFault).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ tags: expect.objectContaining({ path: "enabled_not_boolean", provider: "paddle" }) }),
    );
  });

  it("a string \"true\" is OFF, not coerced", () => {
    const out = parsePaymentProviders({ paddle: { enabled: "true" } });
    expect(out.paddle.enabled).toBe(false);
  });

  it("a non-object entry is dropped and reported", () => {
    vi.mocked(reportPaymentFault).mockClear();
    const out = parsePaymentProviders({ paddle: "yes", fungies: { enabled: true } });
    expect(out.paddle).toBeUndefined();
    expect(out.fungies.enabled).toBe(true);
    expect(reportPaymentFault).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ tags: expect.objectContaining({ path: "entry_not_object", provider: "paddle" }) }),
    );
  });

  it("allProvidersOff keeps every default provider and switches each one off", () => {
    const off = allProvidersOff();
    expect(Object.keys(off).sort()).toEqual(Object.keys(DEFAULT_PAYMENT_PROVIDERS).sort());
    expect(Object.values(off).every((p) => p.enabled === false)).toBe(true);
  });
});

describe("providers.json: loader precedence through the real module", () => {
  it("no file: the inline defaults apply (Whop on, Paddle, Fungies and Polar off)", async () => {
    const m = await import("../src/settings_registry");
    expect(m.isEnabledPaymentProvider("whop")).toBe(true);
    expect(m.isEnabledPaymentProvider("paddle")).toBe(false);
    expect(m.isEnabledPaymentProvider("fungies")).toBe(false);
    expect(m.isEnabledPaymentProvider("polar")).toBe(false);
  });

  it("an unparseable providers.json switches EVERY provider off (fail closed, not the defaults) and is reported", async () => {
    fsState.files = { "providers.json": "{ not json" };
    vi.mocked(reportPaymentFault).mockClear();
    const m = await import("../src/settings_registry");
    expect(m.isEnabledPaymentProvider("paddle")).toBe(false);
    expect(m.isEnabledPaymentProvider("fungies")).toBe(false);
    expect(reportPaymentFault).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ tags: expect.objectContaining({ path: "file_unusable" }) }),
    );
  });

  it("a file with no payments section switches every provider off and is reported", async () => {
    fsState.files = { "providers.json": JSON.stringify({ other: {} }) };
    vi.mocked(reportPaymentFault).mockClear();
    const m = await import("../src/settings_registry");
    expect(m.isEnabledPaymentProvider("whop")).toBe(false);
    expect(reportPaymentFault).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ tags: expect.objectContaining({ path: "payments_section_missing" }) }),
    );
  });

  it("the routing config wins over providers.json: a file cannot switch on a provider the config has off", async () => {
    // payments/config/routing.ts has paddle and fungies off in phase 1. The fixture providers.json says paddle is on; the config is the authority.
    fsState.files = {
      "providers.json": JSON.stringify({
        payments: {
          paddle: { enabled: true, route: "paddle" },
          fungies: { enabled: false, route: "fungies" },
        },
      }),
    };
    vi.mocked(reportPaymentFault).mockClear();
    const m = await import("../src/settings_registry");
    expect(m.isEnabledPaymentProvider("paddle")).toBe(false);
    expect(m.isEnabledPaymentProvider("fungies")).toBe(false);
    expect(reportPaymentFault).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ tags: expect.objectContaining({ path: "switch_disagrees", provider: "paddle" }) }),
    );
  });

  it("a malformed enabled value is reported once, not again as a routing disagreement", async () => {
    // whop is on in the routing config; a non-boolean enabled makes the entry malformed and OFF, which must not also count as a disagreement.
    fsState.files = { "providers.json": JSON.stringify({ payments: { whop: { enabled: "yes", route: "whop" } } }) };
    vi.mocked(reportPaymentFault).mockClear();
    const m = await import("../src/settings_registry");
    expect(m.isEnabledPaymentProvider("whop")).toBe(false);
    const whopReports = vi
      .mocked(reportPaymentFault)
      .mock.calls.filter(([, ctx]) => (ctx as { tags?: { provider?: string } }).tags?.provider === "whop");
    expect(whopReports.map(([, ctx]) => ctx?.tags?.path)).toEqual(["enabled_not_boolean"]);
  });

  it("a provider absent from the file takes its switch from the routing config, so it is registered and off here", async () => {
    fsState.files = { "providers.json": JSON.stringify({ payments: { paddle: { enabled: true, route: "paddle" } } }) };
    const m = await import("../src/settings_registry");
    expect(m.isRegisteredPaymentProvider("fungies")).toBe(true);
    expect(m.isEnabledPaymentProvider("fungies")).toBe(false);
  });

  it("a provider with no switch in the routing config is not enabled, whatever the file says", async () => {
    fsState.files = { "providers.json": JSON.stringify({ payments: { made_up_rail: { enabled: true, route: "made_up_rail" } } }) };
    vi.mocked(reportPaymentFault).mockClear();
    const m = await import("../src/settings_registry");
    expect(m.isEnabledPaymentProvider("made_up_rail")).toBe(false);
    expect(reportPaymentFault).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ tags: expect.objectContaining({ path: "switch_missing", provider: "made_up_rail" }) }),
    );
  });

  it("a missing providers.json falls back to the inline catalogue and is reported as file_missing", async () => {
    fsState.files = {};
    vi.mocked(reportPaymentFault).mockClear();
    const m = await import("../src/settings_registry");
    expect(m.isEnabledPaymentProvider("paddle")).toBe(false);
    expect(m.isRegisteredPaymentProvider("paddle")).toBe(true);
    expect(reportPaymentFault).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ level: "warning", tags: expect.objectContaining({ path: "file_missing" }) }),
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

  it("a missing providers.json still applies the routing switch: a rail switched off in the routing config stays off", async () => {
    // The catalogue has whop ON. Only the routing switch turns it OFF, so a fallback that skips applyLaunchSwitches would fail here.
    vi.doMock("../config/routing.ts", async (importOriginal) => {
      const actual = await importOriginal<typeof import("../config/routing.ts")>();
      return { ...actual, PAYMENT_PROVIDER_SWITCHES: { ...actual.PAYMENT_PROVIDER_SWITCHES, whop: { enabled: false } } };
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
      vi.mocked(reportPaymentFault).mockClear();
      const m = await import("../src/settings_registry");
      expect(m.isEnabledPaymentProvider("ghost_rail")).toBe(false);
      expect(m.isRegisteredPaymentProvider("ghost_rail")).toBe(false);
      expect(reportPaymentFault).toHaveBeenCalledWith(
        expect.any(Error),
        expect.objectContaining({ tags: expect.objectContaining({ path: "descriptor_missing", provider: "ghost_rail" }) }),
      );
    } finally {
      vi.doUnmock("../config/routing.ts");
    }
  });
});

describe("providers.json: a broken copy does not hide or get bypassed", () => {
  it("an unparseable candidate fails closed: paddle is OFF (the report itself is asserted above)", async () => {
    fsState.files = { "providers.json": "{ not json" };
    const m = await import("../src/settings_registry");
    expect(m.isEnabledPaymentProvider("paddle")).toBe(false);
  });
});
