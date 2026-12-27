import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ensureWebhook, loadEnvConfig, persistOrVerifyWebhookSecret, resolveEnvPath } from "../whop-sandbox-setup";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const SET_KEYS_SCRIPT = path.join(REPO_ROOT, "scripts/set-whop-sandbox-keys.sh");

describe("scripts/set-whop-sandbox-keys.sh", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(path.join(os.tmpdir(), "whop-keys-sh-"));
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("inserts a newline before appending WHOP_SANDBOX_API_KEY when .env lacks a trailing newline", () => {
    const envFile = path.join(tmpDir, ".env");
    writeFileSync(envFile, "EXISTING_VAR=abc", "utf8"); // intentionally no trailing newline
    execFileSync("bash", [SET_KEYS_SCRIPT, envFile], {
      input: "placeholder-input\n\n",
      encoding: "utf8",
    });
    const content = readFileSync(envFile, "utf8");
    expect(content.split("\n")).toEqual(["EXISTING_VAR=abc", "WHOP_SANDBOX_API_KEY=placeholder-input", ""]);
  });
});

describe("scripts/whop-sandbox-setup.ts", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(path.join(os.tmpdir(), "whop-setup-"));
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("resolveEnvPath resolves main repo .env from --git-common-dir and falls back to cwd/.env", () => {
    expect(resolveEnvPath("/tmp/wt", () => "/repo/.git\n")).toBe("/repo/.env");
    expect(
      resolveEnvPath("/tmp/wt", () => {
        throw new Error("not a git repo");
      }),
    ).toBe("/tmp/wt/.env");
  });

  it("loadEnvConfig overrides stale shell env from the resolved .env and rejects http:// webhook URLs", () => {
    const envFile = path.join(tmpDir, ".env");
    const apiVar = "WHOP_SANDBOX_API_KEY";
    const urlVar = "WHOP_SANDBOX_WEBHOOK_URL";
    writeFileSync(envFile, `${apiVar}=dotenv-fixture\n${urlVar}=https://hooks.example.com/whop\n`, "utf8");
    vi.stubEnv(apiVar, "stale-shell-fixture");
    vi.stubEnv(urlVar, "https://stale.example.com/whop");

    const cfg = loadEnvConfig(envFile);
    expect(cfg).toEqual({
      apiKey: "dotenv-fixture",
      webhookUrl: "https://hooks.example.com/whop",
    });

    writeFileSync(envFile, `${apiVar}=dotenv-fixture\n${urlVar}=http://hooks.example.com/whop\n`, "utf8");
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(() => loadEnvConfig(envFile)).toThrow(/Unsupported protocol: http:/);
  });

  it("persistOrVerifyWebhookSecret stores webhook.id with the secret and rejects a mismatched webhook.id", () => {
    const secretFile = path.join(tmpDir, ".whop-webhook-secret.local");
    const savedMsg = persistOrVerifyWebhookSecret(secretFile, { id: "hook_1", webhook_secret: "unit-fixture-webhook-secret" });
    expect(savedMsg).toContain(secretFile);
    expect(JSON.parse(readFileSync(secretFile, "utf8"))).toEqual({
      webhook_id: "hook_1",
      webhook_secret: "unit-fixture-webhook-secret",
    });

    chmodSync(secretFile, 0o644);
    const reusedMsg = persistOrVerifyWebhookSecret(secretFile, { id: "hook_1", webhook_secret: null });
    expect(reusedMsg).toContain("existing secret file is kept");
    expect(statSync(secretFile).mode & 0o777).toBe(0o600);

    expect(() => persistOrVerifyWebhookSecret(secretFile, { id: "hook_2", webhook_secret: null })).toThrow(/hook_2/);

    writeFileSync(secretFile, "legacy-plain-text-fixture\n", "utf8");
    expect(() => persistOrVerifyWebhookSecret(secretFile, { id: "hook_1", webhook_secret: null })).toThrow(/hook_1/);
  });
});

describe("ensureWebhook event subscription", () => {
  const URL = "https://pay-test.example/api/billing/webhook/whop";
  const EVENTS = ["payment.succeeded", "refund.created", "refund.updated", "dispute.created", "dispute.updated", "dispute_alert.created", "resolution_center_case.created", "resolution_center_case.updated", "resolution_center_case.decided"];

  function fakeClient(existing: Array<{ id: string; url: string; enabled: boolean; events: string[] }>) {
    const update = vi.fn(async (params: unknown) => ({ id: "wh_updated", params }));
    const create = vi.fn(async (params: unknown) => ({ id: "wh_created", params }));
    const list = vi.fn(async () => existing);
    return { client: { webhooks: { list, update, create } } as never, update, create };
  }

  it("creates a webhook subscribed to the sale event and every refund event", async () => {
    const { client, create, update } = fakeClient([]);
    await ensureWebhook(client, "biz_1", URL, EVENTS);
    expect(update).not.toHaveBeenCalled();
    expect(create).toHaveBeenCalledWith({ url: URL, events: EVENTS });
  });

  it("widens an existing webhook that lacks the refund events", async () => {
    const { client, create, update } = fakeClient([
      { id: "wh_1", url: URL, enabled: true, events: ["payment.succeeded"] },
    ]);
    await ensureWebhook(client, "biz_1", URL, EVENTS);
    expect(create).not.toHaveBeenCalled();
    expect(update).toHaveBeenCalledWith({ id: "wh_1", enabled: true, events: EVENTS });
  });

  it("keeps an existing webhook's other events when it widens it (cubic, PR 175)", async () => {
    const { client, update } = fakeClient([
      { id: "wh_1", url: URL, enabled: true, events: ["membership.went_valid", "payment.succeeded"] },
    ]);
    await ensureWebhook(client, "biz_1", URL, EVENTS);
    expect(update).toHaveBeenCalledWith({
      id: "wh_1",
      enabled: true,
      events: ["membership.went_valid", ...EVENTS],
    });
  });

  it("reuses an enabled webhook that already has every event", async () => {
    const existing = { id: "wh_1", url: URL, enabled: true, events: [...EVENTS, "membership.went_valid"] };
    const { client, create, update } = fakeClient([existing]);
    await expect(ensureWebhook(client, "biz_1", URL, EVENTS)).resolves.toBe(existing);
    expect(create).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });

  it("subscribes the registry's refund events by default", async () => {
    const { client, create } = fakeClient([]);
    await ensureWebhook(client, "biz_1", URL);
    const events = (create.mock.calls[0]?.[0] as { events: string[] }).events;
    expect(events).toEqual(expect.arrayContaining(EVENTS));
  });
});
