import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { STATUS_CODES } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { WhopClient, WhopEnvironment, WhopError, type Whop } from "@whop/sdk";
import dotenv from "dotenv";
import { reportPaymentFault } from "../payments/src/fault_reporter.ts";
import { paymentProviderSetting } from "../payments/src/settings_registry.ts";

const PRODUCT_TITLE = "Hex Expan Sandbox Test";
const VARIANT_TITLE = "Sandbox 9.00 USD One-Time";
const VARIANT_PRICE_USD = 9;
const VARIANT_CURRENCY = "usd";
// The event name comes from the registry (sale_event), the same value the adapter claims, so setup and parser cannot drift.
// Missing configuration fails loudly before any provisioning call.
const WEBHOOK_EVENT: string = paymentProviderSetting("whop")?.sale_event ?? "";
// Refund and dispute notices are subscribed too, from the same registry entry, so the sandbox exercises both paths. A refund notice is
// kept for review, and a full refund ends the link and is booked. A dispute notice is kept and reported; only a lost one goes that way.
const WEBHOOK_EVENTS: string[] = [WEBHOOK_EVENT, ...(paymentProviderSetting("whop")?.refund_events ?? []), ...(paymentProviderSetting("whop")?.dispute_events ?? [])].filter((e) => e !== "");
if (WEBHOOK_EVENT === "") {
  reportPaymentFault(new Error("provider not configured: sale_event missing from the settings registry"), {
    area: "whop.sandbox_setup",
    level: "error",
    tags: { path: "config_sale_event" },
  });
  console.error("whop-sandbox-setup: sale_event is missing from the settings registry; nothing provisioned.");
  // exitCode, not process.exit, so the script ends after its pending output. This script does not initialise Sentry: the fault is
  // printed to the console only.
  process.exitCode = 1;
}

interface EnvConfig {
  apiKey: string;
  webhookUrl: string;
}

export function resolveEnvPath(
  cwd: string = process.cwd(),
  readGitCommonDir: () => string = () =>
    execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], {
      cwd,
      encoding: "utf8",
    }),
): string {
  try {
    const commonDir = readGitCommonDir().trim();
    if (commonDir) return path.join(path.dirname(commonDir), ".env");
  } catch {
    // Fallback when run outside a git repository or worktree.
  }
  return path.join(cwd, ".env");
}

export function loadEnvConfig(envPath: string = resolveEnvPath()): EnvConfig {
  dotenv.config({ path: envPath, override: true, quiet: true });

  const apiKey = (process.env.WHOP_SANDBOX_API_KEY || "").trim();
  const webhookUrl = (process.env.WHOP_SANDBOX_WEBHOOK_URL || "").trim();

  if (!apiKey) {
    throw new Error("Missing required environment variable WHOP_SANDBOX_API_KEY.");
  }
  if (!webhookUrl) {
    throw new Error("Missing required environment variable WHOP_SANDBOX_WEBHOOK_URL.");
  }
  try {
    const parsed = new URL(webhookUrl);
    if (parsed.protocol !== "https:") {
      throw new Error(`Unsupported protocol: ${parsed.protocol}`);
    }
  } catch (err) {
    // Logged before the rethrow, so the bad URL is never a silent failure (this script does not initialise Sentry).
    reportPaymentFault(err, { area: "whop.sandbox_setup", extra: { variable: "WHOP_SANDBOX_WEBHOOK_URL" } });
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`Invalid WHOP_SANDBOX_WEBHOOK_URL: ${detail}`);
  }

  return { apiKey, webhookUrl };
}

function formatError(err: unknown): string {
  if (err instanceof WhopError) {
    const status = err.statusCode ?? err.rawResponse?.status;
    const rawStatusText = err.rawResponse?.statusText?.trim();
    const statusName =
      rawStatusText ||
      (status !== undefined ? STATUS_CODES[status] : undefined) ||
      err.name;
    // The SDK message carries the Whop-side reason, so it is kept with the status number and name.
    if (status !== undefined) {
      return `${status} ${statusName}: ${err.message}`;
    }
    return `${err.name}: ${err.message}`;
  }
  if (err instanceof Error) {
    return err.message;
  }
  return String(err);
}

async function ensureProduct(client: WhopClient, accountId: string): Promise<Whop.ProductListItem | Whop.Product> {
  const page = await client.products.list({ account_id: accountId });
  for await (const item of page) {
    if (item.title === PRODUCT_TITLE) {
      return item;
    }
  }
  return client.products.create({
    account_id: accountId,
    title: PRODUCT_TITLE,
  });
}

async function ensureVariant(
  client: WhopClient,
  accountId: string,
  productId: string,
): Promise<Whop.VariantListItem | Whop.Variant> {
  const page = await client.variants.list({
    account_id: accountId,
    product_ids: [productId],
  });
  for await (const item of page) {
    if (
      item.title === VARIANT_TITLE &&
      item.billing_type === "one_time" &&
      item.currency.toLowerCase() === VARIANT_CURRENCY &&
      item.initial_price === VARIANT_PRICE_USD
    ) {
      return item;
    }
  }
  return client.variants.create({
    account_id: accountId,
    product_id: productId,
    title: VARIANT_TITLE,
    billing_type: "one_time",
    currency: VARIANT_CURRENCY,
    initial_price: VARIANT_PRICE_USD,
  });
}

async function ensureCheckoutConfiguration(
  client: WhopClient,
  accountId: string,
  variantId: string,
): Promise<{ id: string; purchase_url: string }> {
  const page = await client.checkoutConfigurations.list({
    account_id: accountId,
    variant_id: variantId,
  });
  for await (const item of page) {
    if (
      item.mode === "payment" &&
      item.variant?.id === variantId &&
      typeof item.purchase_url === "string" &&
      item.purchase_url.length > 0
    ) {
      return { id: item.id, purchase_url: item.purchase_url };
    }
  }
  const created = await client.checkoutConfigurations.create({
    account_id: accountId,
    variant_id: variantId,
    mode: "payment",
  });
  if (!created.purchase_url) {
    throw new Error(`Checkout configuration ${created.id} did not return a purchase_url.`);
  }
  return { id: created.id, purchase_url: created.purchase_url };
}

export async function ensureWebhook(
  client: Pick<WhopClient, "webhooks">,
  accountId: string,
  webhookUrl: string,
  events: string[] = WEBHOOK_EVENTS,
): Promise<Whop.WebhookListItem | Whop.Webhook> {
  const page = await client.webhooks.list({ account_id: accountId });
  for await (const item of page) {
    if (item.url === webhookUrl) {
      if (item.enabled && events.every((event) => (item.events as string[]).includes(event))) {
        return item;
      }
      return client.webhooks.update({
        id: item.id,
        enabled: true,
        // Widen the hook: keep every event it already has and add the missing ones, so no other subscription is dropped.
        events: [...new Set([...(item.events as string[]), ...events])] as Parameters<typeof client.webhooks.update>[0]["events"],
      });
    }
  }
  return client.webhooks.create({
    url: webhookUrl,
    events: events as Parameters<typeof client.webhooks.create>[0]["events"],
  });
}

export function persistOrVerifyWebhookSecret(
  secretFile: string,
  webhook: { id: string; webhook_secret?: string | null },
): string {
  // The signing secret never goes to stdout. It is written to the gitignored file only, mode 0600, alongside webhook.id.
  // Whop returns webhook_secret only on create, so a re-run verifies the stored webhook_id matches before keeping the file.
  if (webhook.webhook_secret) {
    const payload = JSON.stringify({ webhook_id: webhook.id, webhook_secret: webhook.webhook_secret });
    writeFileSync(secretFile, `${payload}\n`, { encoding: "utf8", mode: 0o600 });
    chmodSync(secretFile, 0o600);
    return `webhook_secret_file=${secretFile}\n`;
  }
  if (existsSync(secretFile)) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(secretFile, "utf8"));
    } catch {
      parsed = null;
    }
    const stored =
      parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as { webhook_id?: unknown; webhook_secret?: unknown })
        : null;
    if (
      stored &&
      stored.webhook_id === webhook.id &&
      typeof stored.webhook_secret === "string" &&
      stored.webhook_secret.length > 0
    ) {
      // The kept file may have been loosened or created by hand: re-enforce owner-only access (cubic P2, PR 170).
      chmodSync(secretFile, 0o600);
      return "webhook_secret=not returned for this existing webhook; the existing secret file is kept\n";
    }
    throw new Error(
      `Existing ${secretFile} does not match webhook ${webhook.id}; delete the sandbox webhook and secret file, then re-run to provision a fresh secret`,
    );
  }
  // No secret came back and no file exists: the webhook cannot verify its deliveries. Fail loudly, do not report success.
  throw new Error("Whop returned no webhook_secret and no secret file exists; delete the sandbox webhook and re-run to get a new secret");
}

async function main(): Promise<void> {
  const config = loadEnvConfig();
  const client = new WhopClient({
    token: config.apiKey,
    environment: WhopEnvironment.Sandbox,
  });

  const account = await client.accounts.me();
  const product = await ensureProduct(client, account.id);
  const variant = await ensureVariant(client, account.id, product.id);
  const checkoutConfig = await ensureCheckoutConfiguration(client, account.id, variant.id);
  const webhook = await ensureWebhook(client, account.id, config.webhookUrl);

  const outputLines = [
    `product_id=${product.id}`,
    `variant_id=${variant.id}`,
    `checkout_configuration_id=${checkoutConfig.id}`,
    `purchase_url=${checkoutConfig.purchase_url}`,
    `webhook_id=${webhook.id}`,
  ];
  process.stdout.write(`${outputLines.join("\n")}\n`);

  const scriptDir = path.dirname(fileURLToPath(import.meta.url));
  const secretFile = path.join(scriptDir, ".whop-webhook-secret.local");
  process.stdout.write(persistOrVerifyWebhookSecret(secretFile, webhook));
}

const isDirectRun = Boolean(process.argv[1]) && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

// Provisioning runs only when invoked directly and the registry supplies sale_event. Errors set exitCode so the process ends after its output.
if (isDirectRun && WEBHOOK_EVENT !== "") {
  main().catch((err: unknown) => {
    reportPaymentFault(err, { area: "whop.sandbox_setup" });
    console.error(formatError(err));
    process.exitCode = 1;
  });
}
