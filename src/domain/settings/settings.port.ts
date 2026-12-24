// B2B e-sign provider strategy. Phase 1 is a single provider (Firma) with no fallback.
export interface ProviderRoute {
  provider: string;
  weight: number;
}

export interface ProviderStrategy {
  distribution: ProviderRoute[];
  fallbacks: string[];
}

export interface EsignSettings {
  strategy: ProviderStrategy;
  revenueSplitDocumentPath: string;
  // Budget (ms) for the terminal-reject quarantine write on the e-sign webhook. Must be a positive integer; the route fails closed otherwise.
  terminalRejectAuditTimeoutMs: number;
  // How often the signer's legal name is read before the agreement is held back. Must be a positive integer.
  signerNameReadAttempts: number;
}

// The portal settings port serves B2B (e-sign) only. Payment (B2C) checkout settings are not part of this port.
export interface PortalSettings {
  esign: EsignSettings;
}

export interface SettingsRegistryPort {
  getPortalSettings(): Promise<PortalSettings>;
}
