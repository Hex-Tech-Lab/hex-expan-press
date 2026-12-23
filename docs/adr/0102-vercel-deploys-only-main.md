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
2. `web/vercel.json` sets `git.deploymentEnabled` to `{"**": false, "main": true}`. Vercel deploys a branch when any matching
   rule is true, so only `main` deploys by itself.
3. A change to a page that needs a look gets one manual preview deployment, created for that commit.
4. The sandbox project keeps its manual deployments from `main`.

## Consequences / Tradeoffs

- Pushes no longer use up the daily limit, and a limit no longer blocks a merge.
- A fault that shows only in a Vercel deployment is found after the merge, not before. After each merge, check that the
  production deployment is READY.
- A merge made while the limit is reached is not deployed by itself later. The next deployment from `main` carries it.
- The setting is read from the branch being pushed, so a branch made before this change still gets previews until it takes in `main`.

## Sources

- https://vercel.com/docs/project-configuration/git-configuration (branch patterns, several matching rules)
- `.github/workflows/ci.yml` (job `checks`, step `pnpm --dir web run build`)
