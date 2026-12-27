import { NextRequest, NextResponse } from "next/server";
import { ESIGN_CONFIG, esignJobUrl } from "../../../src/config/esign";
import { readQstashJob } from "./qstash-job";

/** The body of an e-sign job QStash signed for this address, or the answer to give instead. */
export function readSignedJob(request: NextRequest, job: Parameters<typeof esignJobUrl>[0]): Promise<{ body: string } | { refusal: NextResponse }> {
  return readQstashJob(request, () => esignJobUrl(job), { area: "esign.job", job, maxBytes: ESIGN_CONFIG.job_body_max_bytes });
}
