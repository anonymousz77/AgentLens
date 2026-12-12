# Security Policy

## Supported versions

Security fixes are released for the latest minor version of `skry` on npm.
Skry Cloud fixes are deployed continuously.

## Reporting a vulnerability

Please report vulnerabilities privately through
[GitHub Security Advisories](https://github.com/anonymousz77/AgentLens/security/advisories/new)
("Report a vulnerability"). Do not open a public issue. Include the affected
version, a reproduction, and the impact you observed. You can expect an initial
response within 3 working days and a fix or mitigation plan within 14 days for
confirmed issues. Reporters are credited in the release notes unless they ask
otherwise.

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

### Local dashboard
`skry dashboard` binds to `127.0.0.1`, sends no CORS headers and rejects
requests whose `Host` is not localhost, so other websites cannot read your
session data.

### Generated CI workflow
`skry ci init` pins the exact Skry version in `.github/skry/package.json` with
a committed lockfile (integrity hash). The workflow installs it with `npm ci`
and runs the local binary — it never resolves `skry` from the registry at run
time with your `GITHUB_TOKEN` in scope.
