#!/bin/sh
# Usage: publish-release.sh <tag> <owner/repo> <file>...
# Uploads the files to the tag's draft release, or creates a draft release when the tag
# has none. A published release is refused: files added to it reach users before anyone
# checks them, so every release goes out by publishing a checked draft.
set -eu
tag="$1"
repo="$2"
shift 2
err="$(mktemp)"
trap 'rm -f "$err"' EXIT
if draft="$(gh release view "$tag" --repo "$repo" --json isDraft --jq .isDraft 2>"$err")"; then
	if [ "$draft" != true ]; then
		echo "::error::Release ${tag} is already published; nothing was uploaded. Release a new version through a draft."
		exit 1
	fi
	gh release upload "$tag" "$@" --repo "$repo"
elif grep -q 'release not found' "$err"; then
	gh release create "$tag" "$@" --repo "$repo" --draft --verify-tag \
		--title "GrievousGreps ${tag}" \
		--notes "See CHANGELOG.md. Check an archive with: sha256sum -c SHA256SUMS --ignore-missing, then gh attestation verify <archive> --repo ${repo}."
else
	cat "$err" >&2
	echo "::error::Could not look up the release for ${tag}; nothing was uploaded."
	exit 1
fi
