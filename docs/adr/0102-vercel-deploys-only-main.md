# 0102 — Vercel deploys only main

**Status:** Accepted
**Date:** 2026-12-23
**Amends:** ADR 0078, workflow item "Review deployments". Its other rules stand, the sandbox release gate included.

## Context

The Vercel plan allows 100 deployments a day. On 23 December 2026 the repository made 119 preview and 17 production
deployments in 24 hours, and the limit was reached. Vercel was a required check on `main`, so no pull request could merge.
Almost all previews were branch pushes that nobody opened. The CI job `checks` already runs the full web build on every
pull request and is a required check.

## Decision

1. The Vercel check is not a required check on `main`. The founder approved this on 2026-12-23 and it was applied the same day.
   The other seven required checks and the up-to-date rule stay.
2. `web/vercel.json` sets `git.deploymentEnabled` to `false` for each work-branch prefix in use (`cc/**`, `claude/**`, `feat/**`
   and the others listed there). `main` matches no rule, and Vercel deploys a branch that matches no rule.
3. A change to a page that needs a look gets one manual preview deployment, created for that commit.
4. The sandbox project keeps its manual deployments from `main`.

## Consequences / Tradeoffs

- Pushes no longer use up the daily limit, and a limit no longer blocks a merge.
- A fault that shows only in a Vercel deployment is found after the merge, not before. After each merge, check that the
  production deployment is READY.
- A merge made while the limit is reached is not deployed by itself later. The next deployment from `main` carries it.
- A branch with a new prefix, or with none, gets previews until its prefix is added to the list.
- The setting is read from the branch being pushed, so a branch made before this change still gets previews until it takes in `main`.

## Correction, 2026-12-23

The first version set `{"**": false, "main": true}`, because the Vercel page says a branch is deployed when any matching rule is
true. The merge that carried it (`ce6ef7ed`) got no production deployment and no Vercel status, while the two merges before it
started one within a minute. The cause inside Vercel was not found. The rule list above replaces it, so `main` depends on no rule.

## Amendment, 2026-12-29: two missing prefixes

- On 29 December Vercel reported that the plan's 10 GB of Function Storage was used up. What fills it was not measured: each
  deployment adds to it, those from `main` too. `cl/**` and `agy/**` were not on the list, so each push to them built a preview that
  nobody needed. Both are added. The catch-all rule stays rejected (see the correction above).
- The merge `eca3a39b` got no production deployment either, without a catch-all rule. So that rule may not have been the cause on
  23 December. The cause is still not known; the check after each merge (Consequences) stays.

## Amendment, 2026-12-29: one Node version

The live project ran Node 24 and the test project Node 26, so the test site did not prove the runtime of the live site. The founder
decided on 29 December: both always run exactly the same version. `tech-freeze.json` names Node 24. `engines.node` is `24.x` in both
`package.json` files, and Vercel lets it override the setting of a project. A test ties both, and the workflows that test the shop, to
the frozen version. A move to Node 26 is one change of all of them, after the first live sale.

## Sources

- https://vercel.com/docs/functions/runtimes/node-js/node-js-versions (`engines.node` overrides the project setting)

- https://vercel.com/docs/project-configuration/git-configuration (branch patterns, several matching rules)
- `.github/workflows/ci.yml` (job `checks`, step `pnpm --dir web run build`)
