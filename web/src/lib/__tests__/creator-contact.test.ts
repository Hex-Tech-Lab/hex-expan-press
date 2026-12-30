import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { ESIGN_CONFIG } from "../../../../src/config/esign.ts";
import { creatorContact } from "../creator-contact";

const before = ESIGN_CONFIG.questions_email;
afterEach(() => void Object.assign(ESIGN_CONFIG, { questions_email: before }));

describe("the address for questions about consents and the agreement", () => {
  it.each([
    ["", "support@expanpress.com"],
    ["   ", "support@expanpress.com"],
    [" agreements@example.test ", "agreements@example.test"],
  ])("setting %j shows %s", (setting, shown) => {
    Object.assign(ESIGN_CONFIG, { questions_email: setting });
    expect(creatorContact()).toBe(shown);
  });

  it.each(["book-picker.tsx", "consents/page.tsx", "consents/actions.ts", "consents/esign_done/page.tsx", "dashboard/page.tsx"])("%s names no other address", (file) => {
    const source = readFileSync(new URL(`../../../app/creator/${file}`, import.meta.url), "utf8");
    expect(source).toContain("creatorContact()");
    expect(source).not.toMatch(/email\.support|@expanpress\.com/);
  });
});
