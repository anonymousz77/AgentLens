# Changesets

Every pull request that changes what users see (CLI behaviour, flags, config keys, the library API, scoring) adds a changeset:

```bash
npm run changeset
```

Pick the bump (patch: fix, minor: backwards-compatible feature, major: breaking change) and write one or two plain sentences for the changelog. Documentation, tests and CI changes do not need a changeset.

Changesets accumulate on `main`; no bot opens a release pull request. To cut a release, a maintainer opens an ordinary pull request that runs `npm run changeset:version`, which consumes the pending changesets, bumps `package.json` and writes the new `CHANGELOG.md` section. When that pull request merges, the `Release` workflow (`.github/workflows/release.yml`) tags the commit, creates the GitHub Release with the changelog section as notes and a CycloneDX SBOM attached, and publishes to npm with provenance once npm trusted publishing is enabled for the package. While any changeset is pending, the workflow does nothing. See [CONTRIBUTING.md](../CONTRIBUTING.md#releases-maintainers) for the details and the one-time first publish.
