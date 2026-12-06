# Security policy

## Supported versions

Security fixes are applied to the latest version on the default branch.

## Filesystem Safety

Graft refuses to write through a symlink planted in a repository or its output
directory. The checks run before each write, so they do not cover a link swapped
in between the check and the write: concurrent mutation by a process already
running on the machine is out of scope, because that process needs no such route.

## Release archives

Each release archive is built by `.github/workflows/release.yml` on its target's own GitHub-hosted runner from the tagged commit, and listed in the release's `SHA256SUMS`. The archives carry build provenance and CycloneDX SBOM attestations (`gh attestation verify <archive> --repo yungSNAT/GrievousGreps`). `install.sh` checks the SHA-256 and the archive's entries and that each `gg-*` binary reports the same version as `trail`; it does not check the attestations. `SHA256SUMS` comes from the same release as the archives, so the checksum catches corruption, truncation or a single swapped asset, not a release whose archives and `SHA256SUMS` were both replaced by someone with write access to it; the attestations are the independent check. `install.sh` extracts with the installing user as owner and refuses setuid, setgid and sticky entries, so files from a root install belong to root, not to the account that built the archive. The macOS binaries are not notarised and the Windows binary is not signed.

## Reporting a vulnerability

Report it privately through GitHub's private vulnerability reporting:
https://github.com/yungSNAT/GrievousGreps/security/advisories/new. Do not open
an issue for a suspected security vulnerability. Include a clear description,
reproduction steps, impact and any suggested mitigation.

Use public repositories or fabricated fixtures only. Do not submit private code,
credentials, access tokens, secrets or `.env` content.
