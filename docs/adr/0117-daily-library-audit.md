# 0117 — A daily audit of the libraries the shop runs with

**Status:** Accepted
**Date:** 2026-12-29

## Context

Nobody was told when a library in use got a known weakness: Dependabot alerts are off for this repository, and no workflow asked.
A first `pnpm audit --prod` on 29 December showed three reports rated high, all below `cheerio`. Only one research script
(`getinsight_id_br.ts`) uses it. No page, route or job imports it.

## Decision

1. `.github/workflows/library-audit.yml` runs `pnpm audit --prod --audit-level high` every day, and on a pull request that changes the
   libraries. It fails on high and critical.
2. It is **not** a required check on `main`. A report from outside must not stop an unrelated fix.
3. A red run is judged the same day: can input from outside reach the weak code in the shop? If yes, the library is raised or the way
   is closed before anything else is merged. If no, the reason is written down and the library is raised with the next change.
4. A library that only a script of ours uses stands in `devDependencies`. `cheerio` moves there. So the list that is audited is the
   list the shop runs with.
5. `pnpm audit` is used as it is, no tool of our own.

## Consequences / Tradeoffs

- Development tools are not in this audit. They hold more reports (31 high on 29 December, mostly below the Vercel command line tool).
  They run on our machines and on GitHub's, never in the shop.
- Reports below high are listed in the run and do not fail it. Six moderate and one low are open on the first day.
- The registry must answer. When it does not, the run is red: an audit that did not happen is not a pass.
- GitHub switches off a schedule in a public repository after 60 days without any activity in it.
- Dependabot alerts would add a second pair of eyes. Switching them on is a setting of the repository and the founder's decision.

## Sources

- `pnpm audit --help` (pnpm 12.30.1); https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#schedule
