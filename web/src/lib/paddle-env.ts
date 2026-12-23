/**
 * Paddle env resolution. The environment is read from NEXT_PUBLIC_PADDLE_ENVIRONMENT and must be exactly
 * sandbox or production. The deployment does not refuse sandbox (ADR-0078): the server applies the same rule.
 */

export type PaddleEnvironment = "sandbox" | "production";

export type PaddleEnvironmentResolution =
  | { ok: true; env: PaddleEnvironment }
  | { ok: false; reason: string };

export function resolvePaddleEnvironment(raw: string | undefined): PaddleEnvironmentResolution {
  if (raw !== "sandbox" && raw !== "production") {
    return { ok: false, reason: "NEXT_PUBLIC_PADDLE_ENVIRONMENT must be sandbox or production" };
  }
  return { ok: true, env: raw };
}

export function paddleClientToken(): string | null {
  const raw = process.env.NEXT_PUBLIC_PADDLE_CLIENT_TOKEN;
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}
