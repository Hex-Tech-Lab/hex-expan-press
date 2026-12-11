// H4: the e-sign webhook's 5xx path reaches Sentry with a reason tag (it was console-only). The 5xx stays retryable and is never
// written as a terminal reject. Test world only: the use case and the adapters are stubbed.
import { describe, it, expect, vi, beforeEach } from "vitest";
import type { NextRequest } from "next/server";

const processMock = vi.hoisted(() => vi.fn());

vi.mock("../../../../../../src/use_cases/process_esign_webhook", () => ({
  processEsignWebhookUseCase: (...args: unknown[]) => processMock(...args),
}));
vi.mock("../../../../../../src/adapters/settings/env_settings.adapter", () => ({ EnvSettingsAdapter: class {} }));
vi.mock("../../../../../../src/adapters/database/supabase.adapter", () => ({ SupabaseAdapter: class {} }));
vi.mock("../../../../../../payments/src/fault_reporter", () => ({ reportPaymentFault: vi.fn() }));

import { POST } from "../route";
import { reportPaymentFault } from "../../../../../../payments/src/fault_reporter";

function webhookRequest(): NextRequest {
  return new Request("https://expanpress.com/api/esign/webhook", {
    method: "POST",
    body: "{}",
    headers: { "content-type": "application/json", "user-agent": "firma-test" },
  }) as unknown as NextRequest;
}

describe("H4: e-sign webhook 5xx is reported to Sentry with a reason tag", () => {
  beforeEach(() => {
    processMock.mockReset();
    vi.mocked(reportPaymentFault).mockClear();
  });

  it("an unexpected failure returns 500, is reported with the webhook_server_fault path and the error name as the reason", async () => {
    processMock.mockRejectedValueOnce(new TypeError("supabase client unreachable"));

    const response = await POST(webhookRequest());

    expect(response.status).toBe(500);
    expect(reportPaymentFault).toHaveBeenCalledWith(
      expect.any(TypeError),
      expect.objectContaining({
        area: "esign.webhook",
        tags: expect.objectContaining({ path: "webhook_server_fault", provider: "firma", reason: "TypeError" }),
        extra: { status: 500 },
      }),
    );
  });
});
