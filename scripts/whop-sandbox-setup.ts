import { chmodSync, existsSync, writeFileSync } from "node:fs";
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
if (WEBHOOK_EVENT === "") {
  reportPaymentFault(new Error("provider not configured: sale_event missing from the settings registry"), {
    area: "whop.sandbox_setup",
    level: "error",
    tags: { path: "config_sale_event" },
  });
  console.error("whop-sandbox-setup: sale_event is missing from the settings registry; nothing provisioned.");
  // exitCode, not process.exit: process.exit would end the process before the Sentry event is sent.
  process.exitCode = 1;
}

interface EnvConfig {
  apiKey: string;
  webhookUrl: string;
}

function loadEnvConfig(): EnvConfig {
  const preApiKey = process.env.WHOP_SANDBOX_API_KEY;
  const preWebhookUrl = process.env.WHOP_SANDBOX_WEBHOOK_URL;

  dotenv.config({ override: true, quiet: true });

  const apiKey = (preApiKey || process.env.WHOP_SANDBOX_API_KEY || "").trim();
  const webhookUrl = (preWebhookUrl || process.env.WHOP_SANDBOX_WEBHOOK_URL || "").trim();

  if (!apiKey) {
    throw new Error("Missing required environment variable WHOP_SANDBOX_API_KEY.");
  }
  if (!webhookUrl) {
    throw new Error("Missing required environment variable WHOP_SANDBOX_WEBHOOK_URL.");
  }
  try {
    const parsed = new URL(webhookUrl);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      throw new Error(`Unsupported protocol: ${parsed.protocol}`);
    }
  } catch (err) {
    // Logged and sent to Sentry before the rethrow, so the bad URL is never a silent failure.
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

async function ensureWebhook(
  client: WhopClient,
  accountId: string,
  webhookUrl: string,
): Promise<Whop.WebhookListItem | Whop.Webhook> {
  const page = await client.webhooks.list({ account_id: accountId });
  for await (const item of page) {
    if (item.url === webhookUrl) {
      if (item.enabled && item.events.includes(WEBHOOK_EVENT)) {
        return item;
      }
      return client.webhooks.update({
        id: item.id,
        enabled: true,
        events: [WEBHOOK_EVENT],
      });
    }
  }
  return client.webhooks.create({
    url: webhookUrl,
    events: [WEBHOOK_EVENT],
  });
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

  // The signing secret never goes to stdout. It is written to the gitignored file only, mode 0600.
  // Whop returns webhook_secret only on create, so a re-run finds it null and leaves the existing file alone.
  const scriptDir = path.dirname(fileURLToPath(import.meta.url));
  const secretFile = path.join(scriptDir, ".whop-webhook-secret.local");
  if (webhook.webhook_secret) {
    writeFileSync(secretFile, `${webhook.webhook_secret}\n`, { encoding: "utf8", mode: 0o600 });
    chmodSync(secretFile, 0o600);
    process.stdout.write(`webhook_secret_file=${secretFile}\n`);
  } else if (existsSync(secretFile)) {
    process.stdout.write("webhook_secret=not returned for this existing webhook; the existing secret file is kept\n");
  } else {
    // No secret came back and no file exists: the webhook cannot verify its deliveries. Fail loudly, do not report success.
    throw new Error("Whop returned no webhook_secret and no secret file exists; delete the sandbox webhook and re-run to get a new secret");
  }
}

// Provisioning runs only when the registry supplies sale_event. Errors set exitCode and let Node drain the Sentry queue.
if (WEBHOOK_EVENT !== "") {
  main().catch((err: unknown) => {
    reportPaymentFault(err, { area: "whop.sandbox_setup" });
    console.error(formatError(err));
    process.exitCode = 1;
  });
}
