import { tmpdir } from "node:os";
import { join } from "node:path";

/** A port from the environment. Unset or empty uses the fallback; a set but invalid value fails loudly, never NaN. */
function portFromEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  // Decimal digits only: Number() would otherwise coerce "0x1F", "1e3" and " 80" silently.
  const port = typeof raw === "string" && /^\d+$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isInteger(port) || port <= 0 || port > 65535) throw new Error(`${name} must be a TCP port, got "${raw}"`);
  return port;
}

const mockPort = portFromEnv("E2E_MOCK_PORT", 54399);
const firmaTlsPort = portFromEnv("E2E_FIRMA_TLS_PORT", 54400);
const DEFAULT_APP_PORT = 3100;
const appPort = portFromEnv("E2E_APP_PORT", DEFAULT_APP_PORT);

/** Single source for every E2E port, id and timeout (no scattered magic numbers). */
export const E2E = {
  mockPort,
  /** HTTPS twin of the mock, for Firma: the app's fetchWithRelease refuses http (sealed contract). */
  firmaTlsPort,
  /** Throwaway self-signed cert, regenerated per run; trusted only by the test processes via NODE_EXTRA_CA_CERTS.
   *  Outside test-results/: Playwright wipes that directory at the start of every run. */
  tlsDir: join(tmpdir(), appPort === DEFAULT_APP_PORT ? "expan-e2e-tls" : `expan-e2e-tls-${appPort}`),
  appPort,
  userId: "00000000-0000-4000-8000-0000000000e2",
  /** Creator that owns the E2E test product (products.creator_id, consents.creator_id). */
  creatorId: "00000000-0000-4000-8000-0000000000c1",
  productId: "00000000-0000-4000-8000-0000000000b1",
  /** Fixture creator with one LIVE product, so the B2C landing (/books) lists something to crawl. */
  // Underscore separators: the handle and product slug rules (settings registry, ADR 0065) allow only [a-z0-9] joined by "_".
  liveCreatorHandle: "e2e_live_creator",
  liveProductSlug: "e2e_live_book",
  liveProductId: "00000000-0000-4000-8000-0000000000b2",
  email: "e2e-creator@example.test",
  firmaRecipientId: "rcp_e2e",
  /** Throwaway QStash signing key for the e2e app (not a credential). */
  qstashSigningKey: "e2e-qstash-signing-key-not-a-secret",
  magicLinkTokenHash: "pkce_e2e_magic_link",
  /** next dev compiles each route on first hit — generous on purpose. */
  serverStartTimeoutMs: 180_000,
  testTimeoutMs: 180_000,
  expectTimeoutMs: 30_000,
} as const;

/** The mock as the app sees it: HTTPS, because the app's fetchWithRelease refuses http (sealed contract). */
export const MOCK_URL = `https://127.0.0.1:${E2E.firmaTlsPort}`;
/** The same mock over plain HTTP, for the readiness probe and the test's own calls (no TLS trust needed). */
export const MOCK_HTTP_URL = `http://127.0.0.1:${E2E.mockPort}`;
export const APP_URL = `http://localhost:${E2E.appPort}`;
