#!/usr/bin/env bash
# Only a draft may be repaired. Never clobber a public Release or move an existing tag.
set -euo pipefail
repo=${GITHUB_REPOSITORY:?}
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT

gh api --paginate "repos/$repo/tags?per_page=100" --jq '.[].name' >"$scratch/tags"
python3 -B .github/scripts/check-release-order.py "$TAG" <"$scratch/tags"
if grep -Fxq "$TAG" "$scratch/tags"; then
  git fetch --quiet --no-tags origin "refs/tags/$TAG"
  [[ "$(git rev-parse 'FETCH_HEAD^{commit}')" == "$GITHUB_SHA" ]] || {
    echo 'Tag already points to a different commit; refusing to replace it.' >&2; exit 1;
  }
else
  # Reserve this SHA before any image promotion. A concurrent external creation fails closed.
  gh api --method POST "repos/$repo/git/refs" -f ref="refs/tags/$TAG" -f sha="$GITHUB_SHA" --silent
fi
if draft=$(gh release view "$TAG" --repo "$repo" --json isDraft --jq '.isDraft'); then
  [[ "$draft" == true ]] || { echo 'Release already published; assets and aliases left unchanged.' >&2; exit 1; }
else
  # If the lookup failed for any reason other than a missing Release, creation fails safely.
  gh release create "$TAG" --verify-tag --draft --repo "$repo" --title "PocketFamily $TAG" --notes 'Release candidate: verification pending.'
fi
# Upload and compare both draft assets before the first GHCR write. Partial drafts can be retried.
gh release upload "$TAG" "dist-release/$APK_NAME" dist-release/SHA256SUMS.txt --clobber --repo "$repo"
gh release view "$TAG" --repo "$repo" --json assets,isDraft >"$scratch/release.json"
jq -e --arg apk "$APK_NAME" '.isDraft == true and (([.assets[].name] | sort) == ([$apk, "SHA256SUMS.txt"] | sort))' "$scratch/release.json" >/dev/null
gh release download "$TAG" --repo "$repo" --pattern "$APK_NAME" --pattern SHA256SUMS.txt --dir "$scratch/assets"
cmp dist-release/SHA256SUMS.txt "$scratch/assets/SHA256SUMS.txt"
cmp "dist-release/$APK_NAME" "$scratch/assets/$APK_NAME"
