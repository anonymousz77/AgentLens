# Changesets

Every pull request that changes what users see (CLI behaviour, flags, config keys, the library API, scoring) adds a changeset:

```bash
npm run changeset
```

Pick the bump (patch: fix, minor: backwards-compatible feature, major: breaking change) and write one or two plain sentences for the changelog. Merging to `main` makes the release workflow open or update a "Version Packages" pull request; merging that one publishes to npm. Documentation, tests and CI changes do not need a changeset.
