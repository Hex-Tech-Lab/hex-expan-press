/** A signed agreement as the consent names it: where its PDF is kept, and the fingerprint of that PDF. */
export interface SignedAgreement {
  path: string;
  sha256: string;
}

/** The first store, where the evidence job puts the signed PDF. */
export interface AgreementFiles {
  /** Every signed agreement with a kept PDF, oldest first. Throws when a read fails or `signal` ends it. */
  listSignedAgreements(signal: AbortSignal): Promise<SignedAgreement[]>;
  /** The PDF of the first store. Throws when it cannot be read, also when it is not there. */
  readAgreementFile(path: string): Promise<Uint8Array>;
}

/** The second store, with another company. It has no way to delete or to replace. */
export interface SecondAgreementStore {
  /** Never replaces an object that is already there. */
  put(key: string, bytes: Uint8Array): Promise<"written" | "already_there">;
  /** Null when there is no object. */
  read(key: string): Promise<Uint8Array | null>;
}
