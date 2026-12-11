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
  /** Title of the creator agreement (registry key esign.agreement_title). Names the signing request. */
  agreementTitle: string;
}

// The portal settings port serves B2B (e-sign) only. Payment (B2C) checkout settings are not part of this port.
export interface PortalSettings {
  esign: EsignSettings;
}

export interface SettingsRegistryPort {
  getPortalSettings(): Promise<PortalSettings>;
}
