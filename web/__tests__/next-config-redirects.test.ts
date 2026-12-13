import { readFileSync } from "node:fs";
import { join } from "node:path";
import { matchHas } from "next/dist/shared/lib/router/utils/prepare-destination";
import { describe, expect, it } from "vitest";

import nextConfig from "../next.config";

type Redirect = { source: string; destination: string; statusCode?: number; missing?: Array<{ type: string; value?: string }> };

const WEB = new URL("../", import.meta.url).pathname;

/** The literal `const <name> = "..."` declared in a source file. proxy.ts owns the host gate; next.config.ts owns the redirects. */
function declaredHost(file: string, name = "PAY_HOST"): string | undefined {
  return readFileSync(join(WEB, file), "utf8").match(new RegExp(`const ${name} = "([^"]+)";`))?.[1];
}
const declaredPayHost = (file: string) => declaredHost(file);

describe("legacy redirects never answer on the pay host (F-05, ADR 0061)", () => {
  it("next.config.ts and proxy.ts import both pay hosts from src/lib/pay-hosts.ts and declare no host literal of their own", () => {
    expect(declaredHost("src/lib/pay-hosts.ts", "PAY_HOST")).toBe("pay.expanpress.com");
    expect(declaredHost("src/lib/pay-hosts.ts", "PAY_TEST_HOST")).toBe("pay-test.expanpress.com");
    for (const file of ["next.config.ts", "proxy.ts"]) {
      const source = readFileSync(join(WEB, file), "utf8");
      expect(source, file).toMatch(/import \{ PAY_HOST, PAY_TEST_HOST \} from "\.\/src\/lib\/pay-hosts";/);
      expect(declaredHost(file, "PAY_HOST"), file).toBeUndefined();
      expect(declaredHost(file, "PAY_TEST_HOST"), file).toBeUndefined();
      expect(source.includes('"pay.expanpress.com"') || source.includes('"pay-test.expanpress.com"'), file).toBe(false);
    }
  });

  it("scopes every /c and /d redirect with missing pay and pay-test host conditions", async () => {
    const redirects = (await nextConfig.redirects!()) as Redirect[];
    const legacy = redirects.filter((r) => r.source.startsWith("/c/") || r.source.startsWith("/d/"));
    expect(legacy.map((r) => r.source)).toEqual(["/c/:handle", "/c/:handle/:product", "/d/:token"]);
    for (const r of legacy) {
      expect(r.missing, `${r.source} must exclude both pay hosts`).toEqual([
        { type: "host", value: "pay\\.expanpress\\.com\\.?" },
        { type: "host", value: "pay-test\\.expanpress\\.com\\.?" },
      ]);
    }
  });

  it("keeps the redirects on every other host (no positive host condition)", async () => {
    const redirects = (await nextConfig.redirects!()) as Array<Redirect & { has?: unknown }>;
    for (const r of redirects) {
      expect(r.has, `${r.source} must not be limited to one host`).toBeUndefined();
    }
  });
});

// Request-level check with Next's own condition matcher (the function the server and Vercel's route table use
// for has and missing). A redirect fires only when no missing condition matches the request's Host header.
describe("legacy redirects against real Host headers (#173 F-02)", () => {
  const fires = async (host: string): Promise<boolean> => {
    const redirects = (await nextConfig.redirects!()) as Redirect[];
    const r = redirects.find((x) => x.source === "/c/:handle")!;
    return matchHas({ headers: { host } } as never, {}, [], r.missing as never) !== false;
  };

  it("does not fire on either pay host, bare, trailing-dot, upper-case or with a port", async () => {
    for (const host of [
      "pay.expanpress.com",
      "pay.expanpress.com.",
      "PAY.ExpanPress.com",
      "pay.expanpress.com:443",
      "pay-test.expanpress.com",
      "pay-test.expanpress.com.",
      "pay-test.expanpress.com.:443",
    ]) {
      expect(await fires(host), host).toBe(false);
    }
  });

  it("still fires on the apex, www and look-alike hosts", async () => {
    for (const host of ["expanpress.com", "expanpress.com.", "www.expanpress.com", "payxexpanpress.com", "pay.expanpress.com.evil.test"]) {
      expect(await fires(host), host).toBe(true);
    }
  });

  it("leaves the trailing-slash redirect to proxy.ts, which can see the host (#173 F-03)", () => {
    expect(nextConfig.skipTrailingSlashRedirect).toBe(true);
    expect(nextConfig.trailingSlash).toBe(false);
  });
});
