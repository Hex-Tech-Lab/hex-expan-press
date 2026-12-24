import { SettingsRegistryPort, PortalSettings } from "../../domain/settings/settings.port.ts";
import { ESIGN_CONFIG } from "../../config/esign.ts";

// B2B only. The e-sign defaults come from src/config/esign.ts; env vars override them at deploy time.
export class EnvSettingsAdapter implements SettingsRegistryPort {
  async getPortalSettings(): Promise<PortalSettings> {
    const primary = process.env.ESIGN_PRIMARY_PROVIDER || ESIGN_CONFIG.primary;
    const fallbacks = process.env.ESIGN_FALLBACKS
      ? process.env.ESIGN_FALLBACKS.split(",")
      : [...ESIGN_CONFIG.fallbacks];
    return {
      esign: {
        strategy: {
          distribution: [{ provider: primary, weight: 100 }],
          fallbacks,
        },
        revenueSplitDocumentPath:
          process.env.ESIGN_REVENUE_SPLIT_DOCUMENT_PATH || ESIGN_CONFIG.revenueSplitDocumentPath,
        // Explicit value from the e-sign settings, no fallback here: a missing value is a type error, not a silent default.
        terminalRejectAuditTimeoutMs: ESIGN_CONFIG.terminal_reject_audit_timeout_ms,
        signerNameReadAttempts: ESIGN_CONFIG.signer_name_read_attempts,
      },
    };
  }
}
