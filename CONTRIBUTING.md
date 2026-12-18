# Contributing to Skry

Thanks for helping. Skry scores AI coding-agent sessions, so changes are held to the standard the tool applies: tests with the code, no unexplained score changes, nothing that widens what a scored repository can do to your machine.

## Set up

You need **Node 24** (the CI default; 22.13 is the supported floor and 26 is in the matrix), npm 11, and git.

```bash
git clone https://github.com/anonymousz77/AgentLens.git skry && cd skry
npm ci
npm run typecheck        # root
npm test                 # unit, integration and property tests (Vitest)
```

The dashboard (`dashboard/`) and the site (`site/`) are separate npm projects with their own lockfiles:

```bash
npm ci --prefix dashboard && npm ci --prefix site
cd dashboard && npx tsc --noEmit            # dashboard type-check
cd dashboard && npm run build:deploy        # builds demo + site into dashboard/deploy
```

## Tests

| Command | What it runs |
|---|---|
| `npm test` | all unit, integration and property tests (`src/**/*.test.ts`, `dashboard/src/**/*.test.ts`) |
| `npm run test:coverage` | the same with V8 coverage; fails below the thresholds in `vitest.config.ts` (raise them when coverage rises) |
| `npm run mutation` | Stryker on scoring, check parsers and bisection (about 2 minutes); fails below 90 %, report in `reports/mutation/` |
| `npm run test:e2e` | Playwright against the real local dashboard on a seeded database. Needs `npm run build` and `npx playwright install chromium` first |
| `cd site && npm run test:e2e` | Playwright against the built public site and demo (after `npm run build:deploy` in `dashboard/`) |
| `npm run api:check` | builds the library and compares its public API with `etc/skry.api.md`; use `npm run api:update` after an intended change and commit the report |
| `npm run bench` | the benchmarks behind DESIGN section 9 (results are committed under `bench/results/`) |

Write the test first where you can. Properties (fast-check) belong next to the example tests, as `*.property.test.ts`. Tests use real temporary git repositories and real child processes rather than mocks of them. On a small machine keep Vitest at two workers (the default) and Stryker at `concurrency: 2`.

Two rules the suite enforces: every `child_process` call in `src/` and `bench/` passes `windowsHide: true` (except the interactive agent spawn of `skry run`), and a score is never changed without a test that pins the new number.

## Changes

- Branch from `main`; one topic per pull request.
- **Commit messages** follow [Conventional Commits](https://www.conventionalcommits.org): `feat(scope): ...`, `fix: ...`, `docs: ...`, `test: ...`, `build: ...`, `ci: ...`. Use `!` or a `BREAKING CHANGE:` footer for breaking changes. Keep commits small; explain the why in the body.
- **Changesets**: a pull request that changes what users see (CLI behaviour or flags, config keys, scoring, the library API) adds one with `npm run changeset`: pick patch, minor or major and write one or two plain sentences for the changelog. Tests, docs and CI changes need none.
- **Public API**: what `src/lib.ts` exports is covered by SemVer. After changing it run `npm run api:update` and commit `etc/skry.api.md`; CI fails when the report is stale.
- **Docs**: keep `docs/DESIGN.md`, the CLI reference (`site/src/content/docs/cli.md`) and the README in step with behaviour. Architecture decisions get an ADR in `docs/adr/`.
- **Security-sensitive code** (executable resolution, environment scrubbing, CI trust, the dashboard server): read the trust model in [SECURITY.md](SECURITY.md) first; spawn with argument arrays, never a shell.

## Pull requests

1. Run `npm run typecheck`, `npm test` and, when you touched the dashboard, its type-check and the e2e suites.
2. Open the pull request with the template: what changed and why, how you tested it, and the evidence (counts, numbers from a run you did). Numbers in docs come from a run, with the raw output committed.
3. CI must pass on all 9 OS and Node combinations, plus the dashboard, site and browser jobs. A maintainer reviews and merges (squash).

## Releases (maintainers)

Releases use [Changesets](https://github.com/changesets/changesets), npm trusted publishing and provenance ([ADR-0011](docs/adr/0011-release-changesets-trusted-publishing.md)); no npm token is stored anywhere.

1. Changesets accumulate on `main`. The `Release` workflow opens or updates a "chore: version packages" pull request that bumps the version and writes `CHANGELOG.md`.
2. Merging that pull request makes the workflow run `npm run release` (build, then `changeset publish`) on a GitHub-hosted runner. npm verifies the run through OIDC, publishes with provenance, and the workflow creates the git tag and GitHub Release and attaches a CycloneDX SBOM (`skry-<version>.cdx.json`).

### First publish of the package (one time, by the package owner)

npm lets you configure a trusted publisher only for a package that already exists, and a laptop publish cannot carry provenance, so the very first version is published by hand:

```bash
npm login                                   # opens the browser; the account that will own `skry`
git checkout main && git pull && npm ci
npm run release                             # builds the CLI and dashboard, publishes skry@<version>, tags it locally
git push --follow-tags
```

Then, once, on npmjs.com open the `skry` package, Settings, Trusted Publisher, GitHub Actions, and enter: organization or user `anonymousz77`, repository `AgentLens`, workflow filename `release.yml` (no path), environment empty. npm does not validate this when you save it, so check the first automated run. From then on every release is made by the workflow. Requirements on the runner: GitHub-hosted, npm 11.5.1 or newer, Node 22.14 or newer, `id-token: write` (all set in `.github/workflows/release.yml`).

### Checking a release

```bash
npm view skry dist.attestations            # provenance bundle is present
npm audit signatures                       # in a project that installed skry
```
