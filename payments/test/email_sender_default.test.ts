import { expect, it } from "vitest";
import { isOnSendingDomain } from "../src/email";
import { DEFAULT_GLOBAL } from "../src/settings_registry";

// Without EMAIL_FROM this address sends. Our rule: emails leave from a subdomain. EMAIL_FROM itself is not held to it by the code.
it.each(["sender", "from"] as const)("the built-in %s is on a subdomain of our sending domain", (key) => {
  const { [key]: address, sending_domain } = DEFAULT_GLOBAL.email;
  expect(isOnSendingDomain(address)).toBe(true);
  expect(address.toLowerCase()).not.toContain(`@${sending_domain}`);
});
