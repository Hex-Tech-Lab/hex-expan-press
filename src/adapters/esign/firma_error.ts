const SAFE_WORD = /^[\w.-]{1,64}$/;
const word = (value: unknown): string[] => (typeof value === "string" && SAFE_WORD.test(value) ? [value] : []);
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

function parse(body: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(body);
    return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
  } catch {
    // For example a gateway page. Its text is not logged: it can hold anything.
    console.warn("[firma-adapter] the error answer is not JSON");
    return {};
  }
}

/**
 * What a refused Firma call may say in an error message: its error code, phase, the names of missing fields and the id of a request it
 * kept. Its free text and validation details can quote the signer's name or email, and error messages reach the log and Sentry, so
 * they are left out. Shape: docs.firma.dev, create-and-send, read 24 Dec 2026.
 */
export function describeFirmaError(body: string): string {
  const { code, phase, validation_errors, signing_request_id } = parse(body);
  const missing = list(validation_errors).flatMap((item) => list((item as { missing_fields?: unknown } | null)?.missing_fields).flatMap(word));
  const parts = [
    ...word(code),
    ...word(phase).map((name) => `phase ${name}`),
    ...(missing.length ? [`missing ${[...new Set(missing)].join(", ")}`] : []),
    ...word(signing_request_id).map((id) => `signing request ${id} was kept`),
  ];
  return parts.length ? parts.join("; ") : "no error code";
}

/** The top-level names in an answer that lacks what it should hold, never its values. */
export function describeFirmaShape(data: unknown): string {
  const names = typeof data === "object" && data !== null ? Object.keys(data).flatMap(word) : [];
  return names.length ? `it has ${names.join(", ")}` : "it is empty";
}
