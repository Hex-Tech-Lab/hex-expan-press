# Pairwise Coverage: Billing / Consent / Checkout (rev 4)

- **Model:** `docs/testing/pairwise/billing_consent_checkout.model.txt`
- **Status:** this page and its HTML copy describe the 50 rows of before 2026-12-31. The table has 57 rows since its main case was added; the test asserts all of them.
- **Generated rows:** `docs/testing/pairwise/billing_consent_checkout.rows.tsv` (**50 rows**, 14 factors)
- **PICT binary:** `/usr/local/bin/pict`
- **Asserted by:** `web/app/api/billing/checkout/__tests__/billing_consent_checkout.pairwise.test.ts`, one test per row, against `billing_consent_checkout.oracle.ts`
- **Outcomes across the 50 rows:** 5 x 302 Found; 14 x 400 Bad Request; 26 x 403 Forbidden; 2 x 409 Conflict; 1 x 500 Internal Server Error; 2 x 503 Service Unavailable
- **Generated from the oracle**, so this table follows `expectedOutcome`; regenerate it when the rows or the oracle change.

## Changes in rev 4

- `sandbox_identity` and `creator_kind` columns (the I1 identity match and the house-title exemption).
- Oracle step 10 (F-1, PR #171): a ticked consent on a redirect is carried (Creem link metadata; Whop checkout configuration, whose purchase URL replaces the rail) or refused with 409 `consent_not_carried`.

## Row mapping

| # | consent_kind | decision | provider | provider_path | checkout_mode | sandbox_flag | sandbox_identity | vercel_env | product_state | rail_mode | buyer_email | buyer_consent | buyer_country | creator_kind | Expected HTTP | Asserted by |
|---:|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 1 | `C2_release_approval` | `resolved_by_set` | `lemonsqueezy` | `redirect` | `live` | `false` | `unset` | `unset_node_prod` | `active_rail` | `live` | `absent` | `checked` | `non_us` | `creator` | 403 (country_not_supported) | billing_consent_checkout.pairwise.test.ts row #1 |
| 2 | `C3_revenue_split` | `forked` | `lemonsqueezy` | `redirect` | `sandbox` | `true` | `matches` | `development` | `active_rail` | `sandbox` | `valid` | `unchecked` | `us_territory` | `house` | 503 | billing_consent_checkout.pairwise.test.ts row #2 |
| 3 | `C1_data_accuracy` | `given` | `whop` | `redirect` | `live` | `true` | `unset` | `production` | `active_rail` | `live` | `typo_suggested` | `unchecked` | `us` | `creator` | 302 (redirect) | billing_consent_checkout.pairwise.test.ts row #3 |
| 4 | `C1_data_accuracy` | `refused` | `creem` | `redirect` | `sandbox` | `false` | `mismatch` | `production` | `active_rail` | `sandbox` | `invalid` | `checked` | `non_us` | `house` | 403 (country_not_supported) | billing_consent_checkout.pairwise.test.ts row #4 |
| 5 | `C2_release_approval` | `resolved_by_set` | `polar` | `redirect` | `sandbox` | `true` | `mismatch` | `unset_node_prod` | `active_rail` | `sandbox` | `absent` | `unchecked` | `us` | `house` | 403 | billing_consent_checkout.pairwise.test.ts row #5 |
| 6 | `C3_revenue_split` | `given` | `paddle` | `overlay` | `sandbox` | `false` | `matches` | `preview` | `active_rail` | `sandbox` | `typo_suggested` | `checked` | `us_territory` | `creator` | 403 | billing_consent_checkout.pairwise.test.ts row #6 |
| 7 | `C3_revenue_split` | `forked` | `whop` | `redirect` | `live` | `false` | `unset` | `unset_node_prod` | `active_rail` | `live` | `valid` | `checked` | `us_territory` | `house` | 302 (redirect) | billing_consent_checkout.pairwise.test.ts row #7 |
| 8 | `C2_release_approval` | `resolved_by_set` | `whop` | `redirect` | `sandbox` | `true` | `matches` | `unset_node_test` | `active_rail` | `sandbox` | `valid` | `checked` | `us` | `creator` | 302 (redirect) | billing_consent_checkout.pairwise.test.ts row #8 |
| 9 | `C2_release_approval` | `forked` | `creem` | `redirect` | `sandbox` | `true` | `mismatch` | `preview` | `active_rail` | `live` | `invalid` | `unchecked` | `us` | `creator` | 400 (buyer_email_invalid) | billing_consent_checkout.pairwise.test.ts row #9 |
| 10 | `C1_data_accuracy` | `refused` | `creem` | `redirect` | `sandbox` | `false` | `matches` | `unset_node_prod` | `active_rail` | `live` | `typo_suggested` | `unchecked` | `us_territory` | `house` | 403 | billing_consent_checkout.pairwise.test.ts row #10 |
| 11 | `C1_data_accuracy` | `given` | `lemonsqueezy` | `redirect` | `sandbox` | `true` | `mismatch` | `preview` | `active_rail` | `live` | `valid` | `unchecked` | `non_us` | `house` | 403 (country_not_supported) | billing_consent_checkout.pairwise.test.ts row #11 |
| 12 | `C3_revenue_split` | `resolved_by_set` | `paddle` | `redirect` | `sandbox` | `true` | `matches` | `unset_node_prod` | `no_rails` | `live` | `invalid` | `unchecked` | `non_us` | `house` | 403 (country_not_supported) | billing_consent_checkout.pairwise.test.ts row #12 |
| 13 | `C2_release_approval` | `refused` | `paddle` | `redirect` | `gated` | `true` | `unset` | `preview` | `bare_slug_ambiguous` | `live` | `absent` | `unchecked` | `us_territory` | `creator` | 409 (product_slug_ambiguous) | billing_consent_checkout.pairwise.test.ts row #13 |
| 14 | `C3_revenue_split` | `given` | `creem` | `redirect` | `gated` | `false` | `unset` | `unset_node_test` | `active_rail` | `live` | `absent` | `unchecked` | `non_us` | `house` | 403 (country_not_supported) | billing_consent_checkout.pairwise.test.ts row #14 |
| 15 | `C1_data_accuracy` | `resolved_by_set` | `paddle` | `redirect` | `sandbox` | `false` | `mismatch` | `development` | `release_hash_mismatch` | `live` | `typo_suggested` | `checked` | `us` | `creator` | 403 | billing_consent_checkout.pairwise.test.ts row #15 |
| 16 | `C1_data_accuracy` | `forked` | `paddle` | `redirect` | `gated` | `false` | `unset` | `unset_node_prod` | `bare_slug_ambiguous` | `live` | `invalid` | `checked` | `us` | `house` | 400 (buyer_email_invalid) | billing_consent_checkout.pairwise.test.ts row #16 |
| 17 | `C2_release_approval` | `given` | `fungies` | `redirect` | `sandbox` | `true` | `mismatch` | `unset_node_test` | `active_rail` | `sandbox` | `invalid` | `unchecked` | `us_territory` | `house` | 400 (buyer_email_invalid) | billing_consent_checkout.pairwise.test.ts row #17 |
| 18 | `C1_data_accuracy` | `forked` | `paddle` | `redirect` | `sandbox` | `false` | `matches` | `unset_node_test` | `bare_slug_ambiguous` | `live` | `typo_suggested` | `checked` | `non_us` | `creator` | 403 (country_not_supported) | billing_consent_checkout.pairwise.test.ts row #18 |
| 19 | `C2_release_approval` | `refused` | `paddle` | `redirect` | `live` | `false` | `unset` | `development` | `bare_slug_single` | `live` | `absent` | `checked` | `non_us` | `creator` | 403 (country_not_supported) | billing_consent_checkout.pairwise.test.ts row #19 |
| 20 | `C3_revenue_split` | `refused` | `paddle` | `redirect` | `gated` | `false` | `unset` | `development` | `no_rails` | `live` | `valid` | `checked` | `us` | `creator` | 403 | billing_consent_checkout.pairwise.test.ts row #20 |
| 21 | `C1_data_accuracy` | `forked` | `fungies` | `redirect` | `sandbox` | `false` | `matches` | `preview` | `active_rail` | `live` | `absent` | `checked` | `us` | `creator` | 403 | billing_consent_checkout.pairwise.test.ts row #21 |
| 22 | `C3_revenue_split` | `resolved_by_set` | `paddle` | `redirect` | `sandbox` | `true` | `matches` | `production` | `bare_slug_single` | `live` | `valid` | `unchecked` | `us_territory` | `house` | 400 (product_ref_requires_handle) | billing_consent_checkout.pairwise.test.ts row #22 |
| 23 | `C3_revenue_split` | `refused` | `paddle` | `redirect` | `live` | `true` | `unset` | `unset_node_test` | `release_hash_mismatch` | `live` | `valid` | `unchecked` | `non_us` | `house` | 403 (country_not_supported) | billing_consent_checkout.pairwise.test.ts row #23 |
| 24 | `C2_release_approval` | `resolved_by_set` | `fungies` | `redirect` | `gated` | `true` | `unset` | `development` | `active_rail` | `sandbox` | `typo_suggested` | `unchecked` | `non_us` | `house` | 403 (country_not_supported) | billing_consent_checkout.pairwise.test.ts row #24 |
| 25 | `C3_revenue_split` | `given` | `paddle` | `redirect` | `sandbox` | `true` | `mismatch` | `development` | `bare_slug_ambiguous` | `live` | `invalid` | `unchecked` | `us` | `creator` | 400 (buyer_email_invalid) | billing_consent_checkout.pairwise.test.ts row #25 |
| 26 | `C1_data_accuracy` | `given` | `polar` | `redirect` | `live` | `false` | `unset` | `preview` | `active_rail` | `live` | `invalid` | `checked` | `us_territory` | `creator` | 400 (buyer_email_invalid) | billing_consent_checkout.pairwise.test.ts row #26 |
| 27 | `C1_data_accuracy` | `given` | `paddle` | `redirect` | `sandbox` | `true` | `mismatch` | `preview` | `bare_slug_single` | `live` | `invalid` | `unchecked` | `us` | `house` | 400 (buyer_email_invalid) | billing_consent_checkout.pairwise.test.ts row #27 |
| 28 | `C3_revenue_split` | `forked` | `polar` | `redirect` | `sandbox` | `true` | `matches` | `unset_node_test` | `active_rail` | `live` | `typo_suggested` | `unchecked` | `non_us` | `house` | 403 (country_not_supported) | billing_consent_checkout.pairwise.test.ts row #28 |
| 29 | `C3_revenue_split` | `resolved_by_set` | `creem` | `redirect` | `live` | `true` | `unset` | `development` | `active_rail` | `sandbox` | `valid` | `unchecked` | `us_territory` | `house` | 500 | billing_consent_checkout.pairwise.test.ts row #29 |
| 30 | `C2_release_approval` | `given` | `paddle` | `redirect` | `sandbox` | `true` | `mismatch` | `unset_node_test` | `no_rails` | `live` | `absent` | `unchecked` | `us_territory` | `house` | 403 | billing_consent_checkout.pairwise.test.ts row #30 |
| 31 | `C3_revenue_split` | `refused` | `whop` | `redirect` | `live` | `true` | `unset` | `preview` | `active_rail` | `live` | `absent` | `unchecked` | `us_territory` | `house` | 302 (redirect) | billing_consent_checkout.pairwise.test.ts row #31 |
| 32 | `C2_release_approval` | `forked` | `paddle` | `redirect` | `gated` | `true` | `unset` | `production` | `no_rails` | `live` | `typo_suggested` | `unchecked` | `us` | `house` | 403 | billing_consent_checkout.pairwise.test.ts row #32 |
| 33 | `C2_release_approval` | `refused` | `polar` | `redirect` | `gated` | `true` | `unset` | `production` | `active_rail` | `live` | `valid` | `unchecked` | `non_us` | `house` | 403 (country_not_supported) | billing_consent_checkout.pairwise.test.ts row #33 |
| 34 | `C2_release_approval` | `given` | `paddle` | `redirect` | `gated` | `true` | `unset` | `unset_node_prod` | `bare_slug_single` | `live` | `typo_suggested` | `unchecked` | `us` | `house` | 400 (product_ref_requires_handle) | billing_consent_checkout.pairwise.test.ts row #34 |
| 35 | `C3_revenue_split` | `refused` | `fungies` | `redirect` | `live` | `true` | `unset` | `production` | `active_rail` | `live` | `valid` | `unchecked` | `non_us` | `house` | 403 (country_not_supported) | billing_consent_checkout.pairwise.test.ts row #35 |
| 36 | `C1_data_accuracy` | `resolved_by_set` | `paddle` | `redirect` | `live` | `true` | `unset` | `preview` | `no_rails` | `live` | `invalid` | `unchecked` | `us` | `house` | 400 (buyer_email_invalid) | billing_consent_checkout.pairwise.test.ts row #36 |
| 37 | `C2_release_approval` | `resolved_by_set` | `paddle` | `redirect` | `live` | `true` | `unset` | `production` | `bare_slug_ambiguous` | `live` | `valid` | `unchecked` | `us` | `house` | 409 (product_slug_ambiguous) | billing_consent_checkout.pairwise.test.ts row #37 |
| 38 | `C2_release_approval` | `refused` | `lemonsqueezy` | `redirect` | `gated` | `true` | `unset` | `production` | `active_rail` | `live` | `invalid` | `unchecked` | `us` | `house` | 400 (buyer_email_invalid) | billing_consent_checkout.pairwise.test.ts row #38 |
| 39 | `C1_data_accuracy` | `refused` | `paddle` | `overlay` | `sandbox` | `true` | `unset` | `unset_node_prod` | `active_rail` | `live` | `absent` | `unchecked` | `us` | `house` | 400 (buyer_email_invalid) | billing_consent_checkout.pairwise.test.ts row #39 |
| 40 | `C1_data_accuracy` | `resolved_by_set` | `fungies` | `redirect` | `sandbox` | `true` | `mismatch` | `unset_node_prod` | `active_rail` | `sandbox` | `invalid` | `unchecked` | `non_us` | `house` | 403 (country_not_supported) | billing_consent_checkout.pairwise.test.ts row #40 |
| 41 | `C2_release_approval` | `given` | `paddle` | `redirect` | `sandbox` | `true` | `matches` | `unset_node_prod` | `release_hash_mismatch` | `live` | `invalid` | `unchecked` | `us_territory` | `creator` | 400 (buyer_email_invalid) | billing_consent_checkout.pairwise.test.ts row #41 |
| 42 | `C1_data_accuracy` | `forked` | `paddle` | `redirect` | `sandbox` | `true` | `mismatch` | `production` | `release_hash_mismatch` | `live` | `absent` | `unchecked` | `non_us` | `house` | 403 (country_not_supported) | billing_consent_checkout.pairwise.test.ts row #42 |
| 43 | `C2_release_approval` | `resolved_by_set` | `paddle` | `overlay` | `sandbox` | `false` | `mismatch` | `unset_node_test` | `active_rail` | `sandbox` | `valid` | `checked` | `non_us` | `creator` | 403 (country_not_supported) | billing_consent_checkout.pairwise.test.ts row #43 |
| 44 | `C2_release_approval` | `forked` | `lemonsqueezy` | `redirect` | `live` | `false` | `unset` | `unset_node_test` | `active_rail` | `live` | `typo_suggested` | `checked` | `non_us` | `house` | 403 (country_not_supported) | billing_consent_checkout.pairwise.test.ts row #44 |
| 45 | `C3_revenue_split` | `forked` | `paddle` | `overlay` | `live` | `false` | `unset` | `development` | `active_rail` | `live` | `invalid` | `unchecked` | `us_territory` | `house` | 400 (buyer_email_invalid) | billing_consent_checkout.pairwise.test.ts row #45 |
| 46 | `C2_release_approval` | `refused` | `paddle` | `redirect` | `gated` | `true` | `unset` | `preview` | `release_hash_mismatch` | `live` | `valid` | `checked` | `us` | `creator` | 403 | billing_consent_checkout.pairwise.test.ts row #46 |
| 47 | `C2_release_approval` | `given` | `whop` | `redirect` | `live` | `true` | `unset` | `development` | `active_rail` | `live` | `typo_suggested` | `unchecked` | `us` | `creator` | 302 (redirect) | billing_consent_checkout.pairwise.test.ts row #47 |
| 48 | `C3_revenue_split` | `resolved_by_set` | `polar` | `redirect` | `sandbox` | `true` | `matches` | `development` | `active_rail` | `sandbox` | `typo_suggested` | `checked` | `us_territory` | `creator` | 503 | billing_consent_checkout.pairwise.test.ts row #48 |
| 49 | `C1_data_accuracy` | `forked` | `paddle` | `overlay` | `gated` | `false` | `unset` | `production` | `active_rail` | `live` | `typo_suggested` | `checked` | `us` | `creator` | 403 | billing_consent_checkout.pairwise.test.ts row #49 |
| 50 | `C1_data_accuracy` | `forked` | `paddle` | `redirect` | `sandbox` | `true` | `matches` | `unset_node_test` | `bare_slug_single` | `live` | `invalid` | `unchecked` | `us_territory` | `house` | 400 (buyer_email_invalid) | billing_consent_checkout.pairwise.test.ts row #50 |

## Explicit paths (outside the PICT rows)

Ten named cases in the same test file, outside the PICT rows:

- `resolved_by_set` + `paddle` + `redirect` + `live` + `production` + live rail: 302 Found.
- `resolved_by_set` + `paddle` + `redirect` + `sandbox` + sandbox flag on + `development` + sandbox rail: 302 Found.
- `given` + `paddle` + `redirect` + `sandbox` without the sandbox flag + `development` + sandbox rail: 403 Forbidden.
- `given` + `paddle` + `redirect` + `live` + sandbox flag on + `preview` + sandbox rail (rail mode mismatch): 500 Internal Server Error.
- `given` + `paddle` + `redirect` + `sandbox` + sandbox flag on + `development` + live rail (rail mode mismatch): 500 Internal Server Error.
- `given` + `creem` + `redirect` + `live` + `production` + live rail with buyer consent checked: 302 Found, consent carried as creem metadata.
- `given` + `paddle` + `redirect` + `live` + `production` + live rail with buyer consent checked: 409 `consent_not_carried`, no redirect (F-1).
- `given` + `paddle` + `redirect` + `live` + `production` + live rail with buyer consent unchecked: 302 Found, `user_email` prefilled, no consent parameter (webhook stores `NULL`).
- `given` + `paddle` + `overlay` + `live` + `production` + live rail with `buyer_consent = checked`: 200 OK overlay payload (`customData.buyer_consent = "true"`), verified through `PaddleAdapter` `transaction.completed` webhook -> `buyerEmailConsent === true`.
- `given` + `paddle` + `overlay` + `live` + `production` + live rail with `buyer_consent = unchecked`: 200 OK overlay payload (`customData.buyer_consent = "false"`), verified through `PaddleAdapter` `transaction.completed` webhook -> `buyerEmailConsent === false`.

**Why these exist.** Masking gates (refused heads, gated launch, bare slugs, non-US geo) hide the reachable 200 overlay, 302 redirect, and 500 rail-mode mismatch outcomes in the generated rows. Pairwise coverage counts pairs, not reachable outcomes, so those paths and the overlay-to-webhook `buyer_consent` chain are asserted explicitly.
