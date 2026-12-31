import { createHash } from "node:crypto";
import { ESIGN_CONFIG } from "../config/esign.ts";
import type { AgreementFiles, SecondAgreementStore, SignedAgreement } from "../domain/esign/agreement_files.ts";
import { reportPaymentFault, type PaymentFaultContext } from "../infrastructure/fault_reporter.ts";

const AREA = "esign.agreement_copies";
const isTheSigned = (bytes: Uint8Array, agreement: SignedAgreement) => createHash("sha256").update(bytes).digest("hex") === agreement.sha256;

/** Puts one signed PDF into the second store and reads it back. Throws unless the second store then holds exactly the signed PDF. */
export async function copyAgreement(second: SecondAgreementStore, agreement: SignedAgreement, bytes: Uint8Array): Promise<void> {
  if (!isTheSigned(bytes, agreement)) throw new Error(`the PDF for ${agreement.path} is not the signed one, so it was not copied`);
  await second.put(agreement.path, bytes);
  const copy = await second.read(agreement.path);
  if (!copy || !isTheSigned(copy, agreement)) throw new Error(`the second copy of ${agreement.path} is ${copy ? "not the signed PDF" : "not there after it was written"}`);
}

export interface KeepResult {
  /** Agreements whose two copies were read and compared with the recorded fingerprint. */
  compared: number;
  /** Second copies that were missing and are there now. */
  copied: number;
  /** Agreements without two good copies. Each is reported. */
  failed: number;
  /** False when the run ended at its time budget. */
  complete: boolean;
}

/**
 * The daily check of the signed agreements (ADR 0121): both stores must hold the PDF with the fingerprint in the consent. A missing
 * second copy is made. A file with other bytes is reported and never replaced, because one of the two may be all the proof there is.
 */
export async function keepSignedAgreementsUseCase(files: AgreementFiles, openSecond: () => SecondAgreementStore, now: () => number = Date.now): Promise<KeepResult> {
  const started = now();
  const result: KeepResult = { compared: 0, copied: 0, failed: 0, complete: true };
  const listed = await files.listSignedAgreements(AbortSignal.timeout(ESIGN_CONFIG.agreement_copies_budget_ms));
  if (listed.length === 0) return result;
  // A second store that is not set up is one fault, and the first copies are still checked.
  let second: SecondAgreementStore | null = null;
  try {
    second = openSecond();
  } catch (err) {
    reportPaymentFault(err, { area: AREA, level: "error", tags: { path: "second_store" } });
  }
  // Each run starts at another place, so none is always left out when the budget ends a run.
  const first = started % listed.length;
  for (const agreement of [...listed.slice(first), ...listed.slice(0, first)]) {
    if (now() - started > ESIGN_CONFIG.agreement_copies_budget_ms) {
      result.complete = false;
      reportPaymentFault(new Error(`the daily check of the signed agreements ended after ${result.compared} of ${listed.length}`), { area: AREA, level: "error", tags: { path: "run_incomplete" } });
      break;
    }
    result.compared++;
    // Both are always read, so a fault of one store never hides a fault of the other.
    const [original, copy] = await Promise.allSettled([files.readAgreementFile(agreement.path), second?.read(agreement.path)]);
    let faults = 0;
    const context: PaymentFaultContext = { area: AREA, level: "error", tags: { path: "copy_check_failed" }, extra: { agreement: agreement.path } };
    const reportCopyFault = (err: unknown) => {
      faults++;
      reportPaymentFault(err, context);
    };
    if (original.status === "rejected") reportCopyFault(original.reason);
    else if (!isTheSigned(original.value, agreement)) reportCopyFault(new Error(`the first copy of ${agreement.path} is not the signed PDF`));
    const firstIsGood = faults === 0;
    if (!second) faults++;
    else if (copy.status === "rejected") reportCopyFault(copy.reason);
    else if (copy.value && !isTheSigned(copy.value, agreement)) reportCopyFault(new Error(`the second copy of ${agreement.path} is not the signed PDF`));
    else if (!copy.value && !firstIsGood) reportCopyFault(new Error(`the second copy of ${agreement.path} is missing too`));
    else if (!copy.value && original.status === "fulfilled") {
      try {
        await copyAgreement(second, agreement, original.value);
        result.copied++;
      } catch (err) {
        faults++;
        reportPaymentFault(err, context);
      }
    }
    if (faults > 0) result.failed++;
  }
  return result;
}

/**
 * The signed PDF for its creator: the second store first, then the first one. Only the PDF with the recorded fingerprint is returned.
 * Null when neither store gives it. Each store that did not is reported.
 */
export async function readSignedAgreement(agreement: SignedAgreement, files: Pick<AgreementFiles, "readAgreementFile">, openSecond: () => SecondAgreementStore): Promise<Uint8Array | null> {
  const stores: Array<[string, () => Promise<Uint8Array | null>]> = [
    ["second", async () => openSecond().read(agreement.path)],
    ["first", () => files.readAgreementFile(agreement.path)],
  ];
  for (const [store, read] of stores) {
    try {
      const bytes = await read();
      if (bytes && isTheSigned(bytes, agreement)) return bytes;
      throw new Error(`the ${store} copy of ${agreement.path} is ${bytes ? "not the signed PDF" : "missing"}`);
    } catch (err) {
      reportPaymentFault(err, { area: AREA, level: "error", tags: { path: "download", store }, extra: { agreement: agreement.path } });
    }
  }
  return null;
}
