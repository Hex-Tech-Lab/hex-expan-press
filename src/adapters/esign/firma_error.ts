// The shapes Firma documents. A value of another shape is dropped, never logged: a phone number, an email, a name as usually written.
const CODE = /^[A-Z][A-Z0-9_]{1,63}$/;
const FIELD = /^[a-z][a-z0-9_]{1,63}$/;
const ID = /^[0-9a-f-]{36}$/i;
const shaped = (shape: RegExp) => (value: unknown): string[] => (typeof value === "string" && shape.test(value) ? [value] : []);
const [code, field, id] = [CODE, FIELD, ID].map(shaped);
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
  const answer = parse(body);
  const missing = list(answer.validation_errors).flatMap((item) => list((item as { missing_fields?: unknown } | null)?.missing_fields).flatMap(field));
  const parts = [
    ...code(answer.code),
    ...field(answer.phase).map((name) => `phase ${name}`),
    ...(missing.length ? [`missing ${[...new Set(missing)].join(", ")}`] : []),
    ...id(answer.signing_request_id).map((kept) => `signing request ${kept} was kept`),
  ];
  return parts.length ? parts.join("; ") : "no error code";
}

/** The top-level names in an answer that lacks what it should hold, never its values. */
export function describeFirmaShape(data: unknown): string {
  const names = typeof data === "object" && data !== null ? Object.keys(data).flatMap(field) : [];
  return names.length ? `it has ${names.join(", ")}` : "it is empty";
}

/** Firma's error code in a refused answer, or undefined. */
export function firmaErrorCode(body: string): string | undefined {
  const [found] = code(parse(body).code);
  return found;
}
