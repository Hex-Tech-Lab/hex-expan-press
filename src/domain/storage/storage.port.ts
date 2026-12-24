/**
 * Port for object storage operations (release files, digital downloads, assets).
 */
export interface StoragePort {
  /**
   * Creates a time-limited signed URL for downloading an object.
   * @param path The key/path of the object within the bucket
   * @param expiresInSeconds Duration in seconds for which the URL is valid
   * @param signal Aborted when the caller no longer waits. An adapter then returns null and reports nothing: the caller already did.
   * @returns The signed URL string, or null if creation failed
   */
  createSignedDownloadUrl(path: string, expiresInSeconds: number, signal?: AbortSignal): Promise<string | null>;
}
