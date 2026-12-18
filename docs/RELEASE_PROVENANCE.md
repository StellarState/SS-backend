# Release artifact verification

Pushing a version tag matching `v*` starts the Release workflow. The workflow
builds the application, packages `dist/` with the package manifests and
`BUILD-METADATA.json`, generates a SHA-256 checksum, and creates a GitHub build
provenance attestation for the archive. It verifies both the checksum and
attestation before publishing the GitHub Release. A build, attestation, or
verification failure prevents publication.

## Verify a downloaded release

Install and authenticate the [GitHub CLI](https://cli.github.com/) with access
to the repository. Download the archive and checksum for the desired version:

```bash
gh release download v1.2.3 \
  --repo StellarState/SS-backend \
  --pattern 'stellarsettle-api.tar.gz' \
  --pattern 'sha256sums.txt'
```

Verify the archive's checksum and its GitHub build provenance:

```bash
sha256sum --check sha256sums.txt
gh attestation verify stellarsettle-api.tar.gz \
  --repo StellarState/SS-backend
```

Both commands must succeed. The checksum detects changes to the downloaded
archive; the attestation verifies that GitHub Actions built it from the
repository's recorded source and workflow. Do not deploy the archive if either
verification fails.

The archive records its release tag, source commit, source ref, workflow
reference, and workflow run URL in `package/BUILD-METADATA.json`. To inspect
that metadata without extracting the archive:

```bash
tar -xOf stellarsettle-api.tar.gz package/BUILD-METADATA.json
```
