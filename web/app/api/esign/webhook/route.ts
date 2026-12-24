import { NextRequest, NextResponse } from "next/server";
import { EnvSettingsAdapter } from "../../../../../src/adapters/settings/env_settings.adapter";
import { QstashEvidenceQueue } from "../../../../../src/adapters/esign/qstash_evidence_queue";
import { processEsignWebhookUseCase } from "../../../../../src/use_cases/process_esign_webhook";
import { clientIp } from "../../../../src/lib/client-ip";
import { reportPaymentFault } from "../../../../../src/infrastructure/fault_reporter";
import { classifyEsignFault, settleEsignFault } from "../../../../src/lib/esign-fault";

export const runtime = "nodejs";

// Same 1 MiB cap as the billing webhook (Wave 4 contract).
const MAX_BODY_BYTES = 1_048_576;

async function readBodyCapped(request: NextRequest): Promise<Buffer | null> {
  if (!request.body) return Buffer.alloc(0);
  const reader = request.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_BODY_BYTES) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(Buffer.from(value));
    }
    return Buffer.concat(chunks);
  } catch (err) {
    await reader.cancel().catch(() => {});
    throw err;
  } finally {
    reader.releaseLock();
  }
}

/**
 * E-sign webhook (Wave 6, native route handler — replaces the shim-bridged
 * legacy handler). Firma HMAC verification is fail-closed (Wave 5.1): an
 * unconfigured FIRMA_WEBHOOK_SECRET rejects, never skips validation.
 * It only queues the work of a finished envelope (../complete/route.ts), because Firma waits 5 seconds (ADR 0115 step 5).
 */
export async function POST(request: NextRequest): Promise<NextResponse> {
  const bodyBuffer = await readBodyCapped(request);
  if (bodyBuffer === null) {
    return NextResponse.json({ ok: false, error: "Payload Too Large" }, { status: 413 });
  }
  const body = bodyBuffer.toString("utf8");

  const ip = clientIp(request.headers);
  const userAgent = request.headers.get("user-agent") ?? "";
  // The settings adapter only reads deploy config, so building it cannot fail. It sits outside the failure boundary so the
  // catch below can read the terminal-reject budget.
  const settingsRegistry = new EnvSettingsAdapter();

  try {
    await processEsignWebhookUseCase({ body, headers: Object.fromEntries(request.headers), ip, userAgent }, settingsRegistry, new QstashEvidenceQueue());
    return NextResponse.json({ ok: true });
  } catch (err) {
    const fault = classifyEsignFault(err);
    reportPaymentFault(err, fault.report);
    const responseStatus = await settleEsignFault(fault, err, bodyBuffer, settingsRegistry);
    const error = responseStatus === 500 ? "Internal Server Error" : responseStatus === 503 ? "Service Unavailable" : "Bad Request";
    return NextResponse.json({ ok: false, error }, { status: responseStatus });
  }
}
