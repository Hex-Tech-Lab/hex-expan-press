// backlink.js keeps Back-to-books links absolute on both pay hosts, where /books is a proxy 404.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";

const SRC = readFileSync(join(new URL("../", import.meta.url).pathname, "public/assets/backlink.js"), "utf8");
const ABSOLUTE = "https://expanpress.com/books";

function hrefAfterRun(hostname: string): string {
  const link = { href: ABSOLUTE, setAttribute(_: string, v: string) { this.href = v; } };
  const links = Object.assign([link], { forEach: (fn: (a: typeof link) => void) => [link].forEach(fn) });
  runInNewContext(SRC, { location: { hostname }, document: { querySelectorAll: () => links } });
  return link.href;
}

describe("backlink.js on pay hosts", () => {
  it.each(["pay.expanpress.com", "pay-test.expanpress.com", "pay-test.expanpress.com."])("keeps the absolute link on %s", (host) => {
    expect(hrefAfterRun(host)).toBe(ABSOLUTE);
  });

  it.each(["expanpress.com", "www.expanpress.com", "localhost"])("uses same-origin /books on %s", (host) => {
    expect(hrefAfterRun(host)).toBe("/books");
  });
});
