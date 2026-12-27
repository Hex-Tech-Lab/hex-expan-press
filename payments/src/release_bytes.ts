/** The file is larger than allowed. Reading it again changes nothing, unlike every other fault here. */
export class FileTooLargeError extends Error {
  override name = "FileTooLargeError";
}

/** Counted while it is read: the size a server states in its headers can be missing or wrong. */
export async function readBody(res: Response, maxBytes: number): Promise<Uint8Array> {
  if (!res.body) throw new Error("the answer holds no file");
  const parts: Uint8Array[] = [];
  let size = 0;
  for await (const part of res.body) {
    size += part.byteLength;
    if (size > maxBytes) throw new FileTooLargeError(`the file is larger than ${maxBytes} bytes`);
    parts.push(part);
  }
  // A view, because a second copy of a large book would need its memory again.
  const file = Buffer.concat(parts);
  return new Uint8Array(file.buffer, file.byteOffset, file.byteLength);
}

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
    throw new Error(err instanceof Error ? err.message.replaceAll(url, "[address]") : "unknown error");
  }
}
