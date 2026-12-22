// The live or sandbox mode of a webhook delivery, taken from the credential that verified it (ADR-0078 Decision 1).
import type { ProviderMode } from "../../src/domain/payments/payments.port.ts";
import { reportPaymentFault } from "./fault_reporter.ts";

/** The mode in a credential's env var name, `<PROVIDER>_LIVE_*` or `<PROVIDER>_SANDBOX_*` (ADR-0078 Decision 2). A name with
 *  no mode gives undefined: the sale then carries no mode, and the billing engine refuses it. */
export function credentialMode(secretEnv: string | undefined): ProviderMode | undefined {
  const token = /^[A-Z0-9]+_(LIVE|SANDBOX)_/.exec(secretEnv ?? "")?.[1];
  if (token === "LIVE") return "live";
  if (token === "SANDBOX") return "sandbox";
  return undefined;
}

/** Reports a signed delivery whose payload flag contradicts its credential, and returns the refusal: 422 is terminal, so the
 *  route records the delivery for an operator. */
export function refuseModeConflict(provider: string, mode: ProviderMode): { error: string; status: 422; reported: true } {
  const error = `${provider} payload live/test flag contradicts the ${mode} credential that verified the delivery; refused`;
  reportPaymentFault(new Error(error), {
    area: "payments.provider_mode",
    level: "error",
    tags: { path: "payload_mode_conflict", provider, credential_mode: mode },
  });
  return { error, status: 422, reported: true };
}
