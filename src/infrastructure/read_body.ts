/** The file or the request is larger than allowed. Reading it again changes nothing, unlike every other fault here. */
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
