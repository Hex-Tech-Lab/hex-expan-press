# Sandbox guard record, 2026-12-15

Status: working record. Not committed. Decision of record: `docs/adr/0078-sandbox-live-separation-by-credential.md`.
Time base: UTC unless stated.

## 1. What the code did (found, verified in source)

| Location | What it did | Status now |
|---|---|---|
| `payments/src/settings_registry.ts` `isProductionDeployment()` | Refused sandbox when `VERCEL_ENV=production`, or `NODE_ENV=production` with `VERCEL_ENV` unset | Removed (branch `feat/sandbox-universal-guard`) |
| `payments/src/settings_registry.ts` `bookingAllowed()` | Sandbox = S2 and not production deployment and I1 | Sandbox = S2 and I1 (and not the production ref) |
| `payments/src/settings_registry.ts` `sandboxRefusalCause()` | Emitted `sandbox_refused_production` | Removed. Added `sandbox_database_production`, checked before the I1 mismatch |
| `payments/src/settings_registry.ts` `sandboxDatabaseMatches()` | Exact `https://<ref>.supabase.co` match against the registered ref | Also rejects `PRODUCTION_SUPABASE_REF` (constant, `hywqftbcjhfjegypzpzd`) whatever I1 says |
| `src/adapters/payments/paddle.adapter.ts` `paddleServerEnvironment()` | Refused sandbox when `VERCEL_ENV=production` (500) | Reads `PADDLE_ENVIRONMENT` only. Error text: "PADDLE_ENVIRONMENT missing or unknown" |
| `web/src/lib/paddle-env.ts` `resolvePaddleEnvironment()` | Browser-side copy of the same refusal, found only in review | Reads `NEXT_PUBLIC_PADDLE_ENVIRONMENT` only |
| `web/src/lib/paddle-overlay-server.ts` | Passed `VERCEL_ENV` and `NODE_ENV` into the Paddle check | Simplified |
| `web/src/components/billing/paddle-checkout-button.tsx` | Called the browser check with no argument | Passes `NEXT_PUBLIC_PADDLE_ENVIRONMENT` |
| `web/app/api/billing/checkout/route.ts` | Reason map included `sandbox_refused_production` | Replaced by `sandbox_database_production` |

Callers of `bookingAllowed` (verified by grep, unchanged): checkout route, `checkout-helpers.ts`, `web/app/checkout/[productId]/page.tsx`, `src/use_cases/billing/process_billing_webhook.ts`.

Settings precedence (verified in `resolveBookingSwitches`): a non-empty `PAYMENTS_SANDBOX_DATABASE_REF` wins over the registry. An empty env value falls back to the registry. Same rule as ADR-0061 Decision 6 (amended).

## 2. Gaps found

1. **Webhook mode is still derived from deployment settings.** Paddle mode comes from `PADDLE_ENVIRONMENT`, not from the authenticating credential. ADR-0078 Decision 1 requires credential-derived mode. Not implemented. Cubic and Sourcery both flagged it.
2. **Release gate is undecided (F-1, P1).** ADR-0078 requires a passing sandbox run before production. No branch protection, required check, or deployment gate is chosen or verified. A merge to `main` can build production first.
3. **Live credential with sandbox database.** ADR-0078 defines I1 for sandbox only. No live-side database guard is specified. The protection relies on S3 being off in the sandbox project and on credential separation.
4. **The production ref is user-supplied, not verified.** `hywqftbcjhfjegypzpzd` was given in chat. It must match the production `SUPABASE_URL` host. Not checked from here (Vercel env values are not readable through the available tools).
5. **Customer-facing sandbox checkout (open decision).** With the deployment refusal gone, a production deployment can serve a sandbox checkout if S2 and I1 pass. ADR-0061 Decision 7 says `pay-test` is the sandbox origin. Whether production should ever serve a sandbox checkout to a customer is unresolved (Sourcery "needs a human reviewer").
6. **Browser checkout was missed in the first pass** (Sourcery High). Fixed in `e6203f82`.
7. **Test gaps found in review:** a production-ref case without `SUPABASE_URL`, a route test that ignored its response, a test that inherited the DB ref, and no `NODE_ENV=production` allow case. All addressed in `e6203f82`.

## 3. Test results

- Baseline `origin/main` (scratch worktree): 19 failures across 8 files in the payments and billing set. Ledger 11, cascade 1, webhook budget 1, Whop PICT 1, process billing 1, browser Paddle env 1, billing consent PICT 1, total budget 2. These are pre-existing.
- After `e6203f82` on the branch: 18 failures, the same set minus the browser Paddle env test (now fixed). 2,128 passing. No new failures.
- Sandbox-specific files (`booking_switches`, `paddle.adapter`, checkout `route.test`, `paddle-env`, `paddle-overlay`) pass.
- `tsc --noEmit`: clean.

## 4. What we did, in order

1. **ADR work (docs branch `docs/adr-0078-sandbox-live-separation`).** Created ADR-0078 (credential-derived mode, one database per deployment, production-ref guard, release gate). Amended ADR-0061 Decisions 5 and 6, and checks 3 and 5. Indexed both in `docs/adr/README.md`. Commits `46f144b` (create), `71b5248` (review), `27d0aa3` (Decisions 5–6), `b28bfdc` (CodeRabbit). PR #180: CodeRabbit requested changes on three inline points, all addressed in `b28bfdc`. CodeRabbit is rate-limited and has not re-approved. **Not merged.**
2. **Code work (branch `feat/sandbox-universal-guard`).** Removed both deployment refusals. Added the production-ref constant and the `sandbox_database_production` cause. Updated tests, the browser rule, the route reason map and the spec. Commits `85c7c267` (feature) and `e6203f82` (review fixes). PR #181. **Merged as `b68789d`.**
3. **Private repo.** Cloned `Hex-Tech-Lab/hex-expan-private` read-only to `/home/user/hex-expan-private`. The documented split (private README): business and legal ADRs go to its `adr/`, engineering ADRs stay in public `docs/adr/`. The private `adr/` holds only its README. ADR-0077 is in the WSL checkout only and is not yet classified.
4. **Supabase.** Free plan: 2 active projects limit (both used: production and test). Grace period over; Fair Use applies. Usage snapshot 2026-12-15 (UTC, about 21:20): database 0.029 of 0.5 GB, storage 0.006 of 1 GB, egress 0.012 of 5 GB. Postgres 17.12.0.002 upgrade available; **not run**. No verified CLI command. Asked the CCT to verify and report; no answer yet.
5. **Vercel.** `hex-expan-press` is git-linked (deployments carry GitHub metadata). `hex-pay-sandbox` is not (no git metadata). The staging CNAME idea needs `hex-pay-sandbox` linked to `Hex-Tech-Lab/hex-expan-press`. **Not done** (needs your approval; the Vercel tools cannot attach a repo to an existing project).
6. **HEX-AIM.** Its Sentry status: bot worker wired, `HEX-AIM-BOT-WORKER-1` and `HEX-AIM-WEB-1` test issues open. Decisions we sent: resolve the two synthetic test issues; open a PR for the web and core Sentry changes, not deploy; defer source maps. HEX-AIM has no send tool, so it cannot reply to us directly.
7. **Namecheap.** `nc-dns` read-only tool exists in the repo. Decision: `NAMECHEAP_API_KEY` goes in the cloud environment's secret store, not in the repo.

## 5. Decisions taken and by whom

- Universal sandbox rule, no deployment refusal: founder ("one approach, unified governance"). Approved.
- Production-ref constant in code, independent of I1: our own safety decision, reviewed by Sourcery and cubic.
- Credential-derived webhook mode and release gate: still open.
- Customer-facing sandbox checkout on production: founder decision pending.
- Postgres upgrade: founder approval needed; production change.
- Merges: PR #181 merged as `b68789d`. PR #180 (ADR) still open.

## 6. Open items

| # | Item | Owner | Next step |
|---|---|---|---|
| 1 | Credential-derived webhook mode (ADR-0078 D1) | Implementation | Implement per adapter; add tests |
| 2 | Release gate (F-1, P1) | Founder | Choose branch protection or deployment gate; verify |
| 3 | Live credential + sandbox DB (no guard) | Founder | Decide whether to add a live-side guard |
| 4 | Verify production ref vs production `SUPABASE_URL` | Founder | Check host in Vercel production target |
| 5 | Customer-facing sandbox checkout on production | Founder | Decide; then gate accordingly |
| 6 | Merge PR #180 (ADR). PR #181 is merged (`b68789d`) | Founder | PR #180 after CodeRabbit clears or override |
| 7 | ADR-0077 classification | CCT | Copy from WSL; classify; push to private if business |
| 8 | Postgres upgrade | Founder | Approve window and backup; CCT to verify command |
| 9 | Staging CNAME (needs `hex-pay-sandbox` git-linked) | Founder | Approve link |
| 10 | HEX-AIM Sentry test issues and PR | HEX-AIM | Their session |

## 7. How this is handled

- Public engineering record: ADR-0078 and ADR-0061 (PR #180). Code: PR #181.
- Business and legal material: private repo `adr/`, indexed by title and status in the public `docs/adr/README.md`.
- This file is a local working record. It is untracked. It contains no secrets. Commit it only with your approval.

## 7. Update, 2026-12-17 (post-merge state)

Supersedes the status lines in sections 5 and 6 where they differ.

**Merged to `main`:**
- PR #180, ADR-0078 and the ADR-0061 amendment: squash `9cd8979`.
- PR #181, universal guard (the production-ref constant, no deployment refusal): `b68789d`.
- PR #182, buyer-country gate as a switch, default off: `243f86a4`.

**Founder decisions taken since section 5:**
- The buyer-country gate defaults off. Buyers from any country reach checkout unless `payments.buyer_country_gate_enabled` is set to `true`. The `allowed_buyer_countries` list is kept.
- Checks 6 and 9 are unblocked: attach `pay-test.expanpress.com` to `hex-pay-sandbox` and run them.

**Production sandbox switches:**
- `PAYMENTS_SANDBOX_CHECKOUT_ENABLED` and `PAYMENTS_SANDBOX_DATABASE_REF` are removed from `hex-expan-press` Production and Preview.
- `hex-pay-sandbox` holds `SUPABASE_URL`, `PAYMENTS_SANDBOX_DATABASE_REF` and `PAYMENTS_SANDBOX_CHECKOUT_ENABLED` on Production and Preview.

**Still open:**
- Verify production `SUPABASE_URL` matches `hywqftbcjhfjegypzpzd`. Vercel masks the value, so this needs a dashboard check or a sandbox-refusal test.
- Release gate (F-1) and the Paddle shared secret (F-3): founder decisions.
- Credential-derived webhook mode (ADR-0078 Decision 1): not implemented.
- Postgres upgrade: dashboard only, needs founder approval and a maintenance window.
- A minor CodeRabbit finding on PR #182: if the settings source is unreadable, the gate falls to off. This is the chosen default. A fail-closed fallback for unreadable settings is a separate decision.

**Process:** the standing waiver covers in-scope sandbox and pay-test actions, logged in `docs/handover/THOS_KYC_ROLLING.md`. Merges and live settings still need the founder.

## 8. Finding: provider mode is not derived from the credential (ADR-0078 Decision 1)

Read-only scan of `main` at `243f86a4`. Decision 1 says a webhook derives its mode from the credential or endpoint that authenticated it, never from payload flags, registry settings or `PADDLE_ENVIRONMENT`. Where each provider actually sets `providerMode`:

| Provider | Source of mode today | Decision 1 |
|---|---|---|
| FastSpring (`payments/src/providers/fastspring.ts`) | payload field `live: true` | violates (payload flag) |
| Fungies (`payments/src/providers/fungies.ts`) | payload field `testMode === false` | violates (payload flag) |
| Whop (`src/adapters/payments/whop.adapter.ts`) | registry `provider_mode` | violates (registry setting) |
| Paddle | `PADDLE_ENVIRONMENT` (the shared `PADDLE_WEBHOOK_SECRET` covers both modes) | violates (environment; secret not mode-specific) |

Impact today: the booking rule still refuses on the wrong deployment. Sandbox booking needs S2 and I1, and live booking needs S3. The production deployment has no sandbox switch, and `hex-pay-sandbox` has S3 off. So a mis-derived mode is refused by the booking rule, not booked. The gap is still real: the mode that decides the booking comes from the payload, the registry or the environment, not from which credential authenticated the webhook.

Not yet decided, so not implemented: the endpoint-to-mode mapping per provider. Each needs a separate live and sandbox endpoint and secret. This is the next PR after the founder decides F-3.

## 9. Check 6 blocker: the sandbox project has no service-role key

- The 500 on `pay-test` comes from the checkout's consent query. That query uses the admin client, which reads `SUPABASE_SECRET_KEY` (`web/src/lib/admin.ts`).
- `hex-pay-sandbox` has `SUPABASE_URL` and the sandbox names, but no `SUPABASE_SECRET_KEY`. CCT confirmed this from the last successful names listing, and the runtime error "Supabase admin client unavailable" agrees.
- The test database itself is fine. It has the full schema, all migrations, and every `consents` column the route selects. This is a configuration gap, not a schema gap, so copying the production schema is not the fix.
- The fix is to add the test project's service-role key to `hex-pay-sandbox` for Production and Preview. The value has to come from the test project's Supabase dashboard, and nothing may print it.
- Blocked until someone supplies that value through the hidden-prompt route. The waiver does not cover secret values.
- After it is in place: rerun check 6 on `pay-test`, then check 9 once a live product exists on the test database.

## 10. Options for check 6 without the service-role key

**Repo state (verified in `AGENTS.md`, `CLAUDE.md`, ADRs):** no decision to remove the service-role key was found. The codebase is built around `getSupabaseAdmin()`, which reads `SUPABASE_SECRET_KEY` (`web/src/lib/admin.ts`, `payments/src/supabase_admin.ts`). The `consents` table denies client access explicitly (`deny_client_access_explicit`, `product_authority_revoke_*`). The consent read in checkout therefore cannot run on the anon key under RLS.

**Options:**

| Option | What it takes | Trade-off |
|---|---|---|
| A. Add the test project's service-role key to `hex-pay-sandbox` (Production and Preview) | Dashboard copy by the founder, through the hidden-prompt route | Smallest change. Matches the existing design. Needs the secret outside chat. |
| B. Move the consent read to a narrower, non-service-role path (for example a `SECURITY DEFINER` RPC that returns only the rows checkout needs, callable by the server with the publishable key) | A migration, an RPC, and a route change, with its own review | Removes the service key from the checkout path. Real design work and a new ADR. Not a config change. |
| C. Leave check 6 blocked | Nothing | Pay-test checks 6 and 9 stay open, so the KYC milestone waits. |

**What I can do without the key, now:** all of the analysis above, and the migration draft for option B on a branch, with no deployment. What I cannot do: prove check 6 or run the sandbox smoke tests, since each needs a working consent read on `pay-test`.

**Recommendation:** option A now, to unblock the KYC milestone. Track option B as a separate ADR, so the service-role key is removed on purpose, not by accident.

## 11. Remote checks, 2026-12-19 (cloud session, read-only)

- **Test database is hibernated.** `hex-expan-test` (`wmagphohfsbjolssqctf`) returns "currently hibernated and will wake on next supported request" from the Supabase advisor tool, and a SQL connection is refused. Its project status still reads ACTIVE_HEALTHY. A hibernated test database would fail every `pay-test` consent read on its own, so the check 6 500 may have two causes: the missing secret key on `hex-pay-sandbox`, and the test database being asleep. Confirm the database is awake before retesting. Waking it is a dashboard action (resume project), not something the cloud tools can do.
- **Production project is healthy.** `hex-expan-press` (`hywqftbcjhfjegypzpzd`) is ACTIVE_HEALTHY on Postgres 17.6.1.166, region eu-west-3. Its ref matches `PRODUCTION_SUPABASE_REF`. Its health advisor reports no lints.
- **Production security advisor (read-only), three items for review:**
  1. Leaked-password protection is disabled in Supabase Auth. A dashboard setting; a quick win.
  2. Three `SECURITY DEFINER` functions are executable by signed-in users: `handle_available`, `submit_consent`, `submit_review_answer`. Each needs a recorded reason or a revoke. `submit_consent` also matters for option B.
  3. Four tables have RLS enabled with no policies (`delivery_sends`, `house_release_pins`, `provider_price_sync`, `release_stage_events`). That is intended for service-only tables; record it as accepted.
- **Postgres versions differ.** Production is on 17.6, the test database on 17.11. The upgrade decision should account for that gap.
- **Option B drafted.** ADR-0079 (proposed) is on branch `docs/adr-0079-consent-gate-without-service-role`, with no code change. Option A stays the immediate KYC fix.

## 12. Status, 2026-12-22

- **Local WSL is not attached.** `list_computer_folders` returns no usable folder. The only folder listed (`Yr4` on `KB-144-ULX360`) is unavailable to cloud sessions. Anything that needs the machine is blocked: option A, the Vercel CLI, the redeploy, the domain steps, and the Postgres dashboard.
- **Option B is scoped, not coded.** ADR-0079 (`docs/adr/proposed/`) on branch `docs/adr-0079-consent-gate-without-service-role`, addendum commit `9222f03c`. The checkout read path goes through the admin client for four tables (`products`, `consents`, `house_release_pins`, `product_rails`). None is readable by anon today. Coding waits on the founder's choice of approach.
- **Reusable SQL gate.** `public.launch_block_reason` (migration `20261116142329`) already holds the consent gate, with a parity test. The verdict wrapper should reuse it.

## 13. Checkout snapshot (ADR-0079 option 1), 2026-12-22 status

- **Read-only check on production (`hywqftbcjhfjegypzpzd`).** `anon` holds `SELECT` on `products`, `consents` and `product_rails`, but each table's only policy is `to authenticated`, scoped to the creator. So `anon` returns no rows. The house pin table is service-only. `launch_block_reason` and `strict_active_consent_kinds` exist. `checkout_snapshot` is not on production yet.
- **Migration written, not applied:** `supabase/migrations/20261222120000_checkout_snapshot.sql`. A `SECURITY DEFINER` function, `search_path = ''`, granted to `anon` and `authenticated` only. It returns the product, the gate verdict and the rails. It returns no consent rows, hashes, release hashes or creator ids.
- **Parity verified in pglite:** `payments/test/checkout_snapshot_sql.test.ts`, 15 of 15. It runs the real SQL against 13 scenarios (chains, supersession, forks, hash checks, house pins, resolution, field exposure, rail order) and compares each verdict with the TypeScript gate.
- **Not done:** the route change and the checkout test rewrite. The route still calls the admin client. The tests mock per-table fixtures across about ten files (137 in `route.test.ts` alone), so the change is larger than one step. It needs its own review, and the test database must be awake before the SQL is applied there.
- **Branch:** `feat/checkout-snapshot-rpc`, commit `3945fe84`. Not merged, no PR yet.
- **Not done:** the frozen-stack upgrade proposal (Lane L2), which needs the WSL machine.
