import { FileTooLargeError, readBody } from "../../src/infrastructure/read_body.ts";

export { FileTooLargeError, readBody };

/** Reads a file from a signed address into memory, and stops as soon as it is larger than allowed. The address is a secret: no error names it. */
export async function readAtMost(url: string, maxBytes: number, timeoutMs: number): Promise<Uint8Array> {
  try {
    const res = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) {
      await res.body?.cancel();
      throw new Error(`HTTP ${res.status} ${res.statusText}`.trim());
    }
    return await readBody(res, maxBytes);
  } catch (err) {
    if (err instanceof FileTooLargeError) throw err;
    throw new Error(err instanceof Error ? err.message.replaceAll(/https?:\/\/\S+/g, "[address]") : "unknown error");
  }
}
