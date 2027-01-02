/** What this site lacks to book a paid sale and give the buyer the book, asked by the checkout page and the checkout route. */
import { deliveryGaps } from "../../../payments/src/delivery_gaps.ts";
import { GLOBAL, isMoneyPath } from "../../../payments/src/settings_registry.ts";

/**
 * Every gap at once, by name and never with a value. Empty on a developer's computer.
 * While each buyer gets a marked copy, a site that cannot make one would take the money and send nothing (hand_over_to_marking.ts). That
 * holds for the whole site: also a book that is no PDF waits until the settings are there.
 */
export async function saleSetupGaps(): Promise<string[]> {
  const gaps = deliveryGaps();
  if (!GLOBAL.watermark.enabled || !isMoneyPath()) return gaps;
  // Loaded only here: it brings the PDF library, which a checkout without marked copies does not need.
  const { markingSetupGaps } = await import("./marking_setup.ts");
  return [...gaps, ...markingSetupGaps()];
}
