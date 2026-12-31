import { GLOBAL } from "../../../payments/src/settings_registry.ts";
import { ESIGN_CONFIG } from "../../../src/config/esign.ts";

/** Where a creator writes about consents and the agreement: the address of the settings, or support while that is empty. */
export const creatorContact = (): string => ESIGN_CONFIG.questions_email.trim() || GLOBAL.email.support;
