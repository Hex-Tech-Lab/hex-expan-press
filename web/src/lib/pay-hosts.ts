// Payment hostnames (ADR 0061 and its 2026-12-13 amendment). One source for proxy.ts, next.config.ts and the redirect test,
// and for the checkout gate once PR 174 lands, so the sandbox-only gate cannot drift from the host the proxy confines.
/** The only live checkout origin. */
export const PAY_HOST = "pay.expanpress.com";
/** The sandbox and KYC checkout origin. It takes sandbox checkouts only. */
export const PAY_TEST_HOST = "pay-test.expanpress.com";
