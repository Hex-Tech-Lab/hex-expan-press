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

## Amendment 1 (2026-12-30): all open reports closed, development tools included

The founder asked for the GitHub warnings to be fixed, and Dependabot alerts are on now. `pnpm audit` without `--prod` went from 74
reports (31 high) to none.

1. A parent package is raised first. Raised here: `@sentry/node`, `@sentry/nextjs`, `vitest`, `@vitest/coverage-v8`, `glob`, `vercel`.
   Each is on a stable release at least a week old.
2. An override in `pnpm-workspace.yaml` is used only where no parent on a fixed version exists. New or wider
   here: `undici`, `tar`, `zod`, `semver` 7.5.4 and `ajv` below the `vercel` command line tool, which no page, route or job loads;
   `minimatch` below ESLint, `ts-morph`, `glob`, `vercel` and the build plugins of Sentry; `hono` below `creem`, which is switched off. `undici`, `tar`,
   `zod` and `minimatch` go up by a major step.
3. An audit without a report is not a proof that the package still works. `cheerio` with the lifted `domutils` and `css-what` passed the
   audit and then failed on the first selector. It has no release on the fixed versions, so it is removed. `getinsight_id_br.ts` reads
   the page with `jsdom`, which this repository already used for its tests.
4. Sentry 11.29 has a collecting option that 11.0 did not have (`mcp`), on by default. `web/src/lib/sentry-data-collection.ts` switches it
   off, and its type now fails the typecheck when an upgrade adds another one, or when one is switched on.
5. Measured with a built shop and a local catcher in place of Sentry: cookies, request headers and download tokens did not arrive, on 11.0
   and on 11.29. The query of the page address did, on both: Next.js writes it into `request_path` and `http.target` itself. It is cut
   off now in `redactDownloadTokens`, which all three Sentry configs use.
6. Sentry 11.29 also writes a public route, `/sentry-tunnel`, into every build on Vercel. It passes reports of browsers on to our own
   Sentry project. We do not use it, so `tunnelRoute: false` in `web/next.config.ts` switches it off, and a test with the real package
   watches it. Only a build with `VERCEL=1` shows it: an upgrade of a build plugin is tried that way from now on.
