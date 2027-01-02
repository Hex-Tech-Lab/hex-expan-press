import { expect, it } from "vitest";
import { isOnSendingDomain } from "../src/email";
import { DEFAULT_GLOBAL } from "../src/settings_registry";

// Without EMAIL_FROM this address sends. The main domain itself never sends emails.
it.each(["sender", "from"] as const)("the built-in %s is on a subdomain of our sending domain", (key) => {
  const { [key]: address, sending_domain } = DEFAULT_GLOBAL.email;
  expect(isOnSendingDomain(address)).toBe(true);
  expect(address).not.toContain(`@${sending_domain}`);
});
