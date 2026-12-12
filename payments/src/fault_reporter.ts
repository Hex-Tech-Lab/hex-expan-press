/**
 * Re-export of the shared fault reporter (src/infrastructure/fault_reporter.ts). B2C callers keep this import path. The
 * implementation lives in the shared module so the B2B e-sign side does not import payments/ (ADR 0072).
 */
export { reportPaymentFault } from "../../src/infrastructure/fault_reporter.ts";
export type { PaymentFaultContext } from "../../src/infrastructure/fault_reporter.ts";
