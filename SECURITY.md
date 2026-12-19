# Security Policy

## Supported versions

| Version | Supported |
|---|---|
| Latest `1.x` release of `skry` on npm | Yes: security fixes are released as patch or minor versions |
| Anything older than the latest minor | No: upgrade to the latest release |
| Pre-release builds from `main` | Fixed on `main`, no backports |

Skry Cloud fixes are deployed continuously. The package has not been published to npm yet; until the first release the supported code is `main`.

## Reporting a vulnerability

Report privately through GitHub's private vulnerability reporting:
[open a report](https://github.com/anonymousz77/AgentLens/security/advisories/new)
(repository **Security** tab, **Report a vulnerability**). Do not open a public issue or pull request. Include the affected
version, a reproduction, and the impact you observed. You can expect an initial
response within 3 working days and a fix or mitigation plan within 14 days for
confirmed issues. Reporters are credited in the release notes unless they ask
otherwise.

## Releases and supply chain

- Skry is not on npm yet. npm allows a trusted publisher only for a package that already exists, so the first version is published once by hand by the package owner and has no provenance attestation ([CONTRIBUTING.md](CONTRIBUTING.md#first-publish-of-the-package-one-time-by-the-package-owner)).
- After that, versions are published only by the `Release` GitHub Actions workflow using npm trusted publishing (OIDC): no npm token exists to leak, and each version carries a provenance attestation tying it to the commit and workflow that built it. Check with `npm audit signatures`.
- The same workflow attaches a CycloneDX SBOM of the production dependencies to each GitHub Release.
- `skry ci init` pins the exact Skry version with an integrity hash in the generated workflow (see below).

## Dependency audit

`npm audit` reports **0 vulnerabilities** in the three projects of this repository (root CLI and library, `dashboard/`, `site/`), checked on 2026-12-18. Fixes that needed more than a patch update:

| Project | Finding | Resolution |
|---|---|---|
| root | `semver` ReDoS (GHSA-rfgr-cjwv-66j6) pinned to 7.7.x by `@microsoft/api-extractor` and `@rushstack/node-core-library` | `overrides` to `semver ^7.8.6` (development tooling only) |
| root | `minimatch` DoS (GHSA-g3hv-75wg-m249) in `@stryker-mutator/core` | `overrides` to `minimatch ^11.0.18` (development tooling only) |
| dashboard | `vite` 5 / `esbuild` dev-server request exposure and path traversal; `react-router` 6 open redirect and ReDoS | `vite` 6.4.6, `react-router-dom` 7.18.8 (the demo and dashboard builds and both Playwright suites pass) |
| site | `css-what` selector DoS (through `astro` > `svgo` > `css-select`) | `overrides` to `css-what ^8.1.0`; the only other fix is downgrading Astro by two major versions |

No exceptions are open. When a future audit finding cannot be fixed without a breaking change, it is listed here with the reason it does not apply to Skry's use (for example: development-server only, never shipped in `dist/`) and the date to revisit.

## Trust model

Skry runs on developer machines and in CI, next to code it does not control.
These are the boundaries it enforces (details in
[`docs/DESIGN.md` §10](docs/DESIGN.md#10-security-and-threat-model)).

### Running a project's checks
- Skry executes the repository's own test, type-check and lint commands —
  exactly what `npm test` or `pytest` would run. **Running Skry on a
  repository runs that repository's code.** Only score repositories and pull
  requests you would build yourself; in CI use the `pull_request` event (no
  secrets for forks), never `pull_request_target`.
- Commands are spawned without a shell, with argument arrays.
- Executables are resolved from **absolute PATH entries outside the
  repository** only (checked both as written and after resolving symlinks and
  junctions), and the canonical file is what gets executed. A repository cannot
  shadow `npm`, `python` or `tsc` by planting files in its tree. On Windows,
  `NoDefaultCurrentDirectoryInExePath` is set for child processes.
- Each check has a timeout; on timeout or cancellation the **whole process
  tree** is killed, including descendants that outlived their parent.

### Environment variables given to checks
Checks receive only a closed allow-list of toolchain variables (PATH, HOME,
locale, `NODE_OPTIONS`, `PYTHONPATH`, `GOPATH`, …). On top of that:
- names that look like credentials (`*TOKEN*`, `*SECRET*`, `*PASSWORD*`,
  `*_KEY`, `*_PAT`, `*AUTH*`, …) are withheld;
- values that look like credentials (URL user-info such as
  `https://user:pass@host`, GitHub/GitLab/npm/AWS/Slack/OpenAI/Anthropic
  token formats, private keys, JWTs) are withheld whatever the variable is
  called.

Allowing more:
- `SKRY_CHECKS_ENV_ALLOW=NAME1,NAME2` (set by you, outside the repository) is
  **trusted** and passes those variables unchanged.
- `checks.env.allow` in `.skry/config.json` is **repository-controlled** — a
  pull request can edit it — so it can only add non-credential names, and
  their values are still screened. Under `skry ci` the working tree's list is
  ignored; the list committed on the base commit is used instead.
- Repository-supplied `timeout_ms` and `concurrency` are clamped (1 s–30 min,
  at most 8 parallel checks).
- Repository config can only add curated test-steering names (`TEST_*`,
  `E2E_*`, `FEATURE_*`, `FF_*`, `DEBUG`, `LOG_LEVEL`, `NODE_ENV`/`APP_ENV`-style
  environment selectors, `TZ`, `PORT`, `HOST`, `BASE_URL`); anything else —
  including `DATABASE_URL` — needs `SKRY_CHECKS_ENV_ALLOW`.

### CI trust model (`skry ci` on a pull request)
In CI the checkout *is* the pull request. Skry splits what it reads:

| Comes from the base commit (trusted once merged) | Comes from the PR head (untrusted) |
|---|---|
| Every `.skry/config.json` setting (`git show <base>:.skry/config.json`): the check-environment allow-list, scoring weights, the gate's `min_score`, timeouts and concurrency | The code under test and the detected test/type/lint commands (including `package.json` scripts) |
| | The workflow file itself and the flags it passes (`--min-score`, `--no-fail`): a `pull_request` build runs the PR's copy |

Without a base, the settings come from the config committed at HEAD only for
builds of a protected branch (GitHub `push` or `workflow_dispatch` with
`GITHUB_REF_PROTECTED=true`, and `schedule`, which runs the default branch;
GitLab `push`, `schedule` or `web` with `CI_COMMIT_REF_PROTECTED=true`). Any
other CI build without a base might be a pull request or an unprotected
branch, so the defaults apply and `skry ci` warns. If a base is given but
cannot be resolved (a shallow clone), the defaults apply and `skry ci` prints
a warning; check out with `fetch-depth: 0`.

Skry recognises CI agents by `CI` and by the markers of systems that do not
set it (Azure Pipelines, Jenkins, TeamCity, Buildkite and others). A CI system
that sets none of them looks like a developer's machine, where HEAD's
committed config is used without a base: on such a system, set `CI=true` or
always pass `--base`. The working tree's own `.skry/config.json` is used only
with `--working-tree-config`, which `skry ci` refuses in CI.

Never taken from the PR: the credential allow-list, any result Skry cached
(result caching is off under `skry ci`), incremental caches of the tools Skry
invokes directly (redirected to a fresh scratch directory), and executables
inside the checkout. Skry cannot protect a score from the PR's own test
scripts: a PR that rewrites `"test"` in `package.json`, or points jest at a
cache directory it commits, controls what that script reports. Review changes
to test scripts and test configuration like any other code. On GitHub, the `pull_request` event also gives fork PRs a
read-only token and no secrets — keep using it; `pull_request_target` would run
PR code with your secrets.

### Local dashboard
`skry dashboard` binds to `127.0.0.1`, sends no CORS headers and rejects
requests whose `Host` is not localhost, so other websites cannot read your
session data.

### Public site and demo
The site, docs and in-browser demo (`dashboard/vercel.json`) are served with a
Content-Security-Policy that allows only same-origin scripts, styles, fonts,
images and connections (plus inline styles and `data:` images), no plugins and
no framing (`frame-ancestors 'none'`, `X-Frame-Options: DENY`), along with
`X-Content-Type-Options: nosniff` and `Referrer-Policy:
strict-origin-when-cross-origin`. The site build emits no inline scripts, and
its end-to-end tests run under the same headers and fail on any policy
violation.

### Generated CI workflow
`skry ci init` pins the exact Skry version in `.github/skry/package.json` with
a committed lockfile (integrity hash). The workflow installs it with `npm ci`
and runs the local binary — it never resolves `skry` from the registry at run
time with your `GITHUB_TOKEN` in scope.

### Skry Cloud
Skry Cloud is optional and self-hosted; nothing leaves your machine unless you
run `skry push` against a deployment you configured.

- **What is sent.** Summaries only: scores, check counts, diff statistics,
  effort, agent and model names, regression descriptions. Never source,
  patches, file or repository paths, raw check output, commit SHAs, branch
  names or prompts. The server rejects unknown fields, so a client bug cannot
  widen the payload. Task text is off by default; when enabled it is scrubbed
  of secrets and paths, or hashed. `skry push --dry-run` prints exactly what
  would be sent.
- **Where it goes.** The endpoint and key come only from `SKRY_CLOUD_URL` /
  `SKRY_CLOUD_KEY` or your user config file, never from a repository's
  `.skry/config.json`, so a cloned repository cannot redirect your sessions. A
  repository may only make redaction stricter. HTTPS is required except for
  `localhost`; redirects are not followed.
- **API keys.** `skry_<prefix>_<secret>`. The database stores the public
  prefix and `sha256(secret)` only; the key is shown once at creation.
  Comparison is constant-time, including for unknown prefixes. Keys can be
  revoked and can only ingest, never read.
- **Org isolation.** Postgres row-level security on every table. Dashboard
  reads run under the signed-in member's own Supabase token, so the database,
  not the API code, decides what each caller sees; missing and forbidden orgs
  both answer 404. Write and admin functions are executable only by the
  service role, whose key lives only in the server's environment. Tests run as
  each role (`anon`, `authenticated`, `service_role`) and prove one org can
  neither read nor write another's rows.
- **Abuse limits.** 1 MiB body limit, at most 50 sessions per request, and a
  per-key token bucket in Postgres (429 with `Retry-After`).
- **Retention.** Sessions are deleted after the org's `retention_days`
  (default 90) by a daily `pg_cron` job.
- **Error reporting.** Sentry is off unless `SENTRY_DSN` / `VITE_SENTRY_DSN`
  is set; events are sent without user data, request bodies, headers,
  cookies, query strings or breadcrumbs, and the dashboard records no session
  replays.

Report vulnerabilities in the Cloud API or its SQL the same way as any other
(see above).
