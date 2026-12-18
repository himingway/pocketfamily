#!/usr/bin/env bash
set -euo pipefail
umask 077
export LC_ALL=C

die() { echo "::error::$1" >&2; exit 1; }

[[ "${GITHUB_ACTIONS:-}" == true ]] || die 'GHCR push is intended to run inside GitHub Actions.'
[[ -n "${GITHUB_REPOSITORY:-}" && -n "${GITHUB_ACTOR:-}" && -n "${GITHUB_TOKEN:-}" ]] ||
  die 'GITHUB_REPOSITORY, GITHUB_ACTOR, and GITHUB_TOKEN are required.'
[[ "${RELEASE_ARCHIVE:-}" == "${RUNNER_TEMP:-/tmp}"/pf-docker.*/image.tar &&
   -f "$RELEASE_ARCHIVE" && ! -L "$RELEASE_ARCHIVE" &&
   "${RELEASE_CHECKSUM:-}" =~ ^[0-9a-f]{64}$ &&
   "${RELEASE_DIGEST:-}" =~ ^sha256:[0-9a-f]{64}$ ]] ||
  die 'Missing or invalid verified OCI archive candidate.'
[[ "$(sha256sum "$RELEASE_ARCHIVE" | cut -d ' ' -f 1)" == "$RELEASE_CHECKSUM" ]] ||
  die 'OCI archive checksum changed after smoke test.'
[[ -n "${IMAGE_TAGS:-}" ]] || die 'IMAGE_TAGS must list at least one tag to push.'

repo_lower=$(printf '%s' "$GITHUB_REPOSITORY" | tr '[:upper:]' '[:lower:]')
image_repo="ghcr.io/${repo_lower}"
target="docker://${image_repo}"

scratch=$(mktemp -d "${RUNNER_TEMP:-/tmp}/pf-ghcr-auth.XXXXXXXX")
trap 'rm -rf "$scratch"' EXIT
auth="$scratch/auth.json"
raw="$scratch/manifest.json"

python3 -B - "$auth" <<'PY'
import base64
import json
import os
import sys

pair = (os.environ["GITHUB_ACTOR"] + ":" + os.environ["GITHUB_TOKEN"]).encode()
with open(sys.argv[1], "x", encoding="utf-8") as out:
    json.dump({"auths": {"ghcr.io": {"auth": base64.b64encode(pair).decode()}}}, out)
PY
unset GITHUB_TOKEN

manifest_digest() { printf 'sha256:%s' "$(sha256sum "$raw" | cut -d ' ' -f 1)"; }

primary_tag=""
read -r -a tags <<<"$IMAGE_TAGS"
for tag in "${tags[@]}"; do
  [[ "$tag" =~ ^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$ ]] || die "Invalid OCI tag: $tag"
  if [[ -z "$primary_tag" ]]; then
    primary_tag="$tag"
  fi
  # Immutable/version tags are processed first. Re-read registry state before
  # each moving alias; concurrent Release workflows are also serialized globally.
  if [[ "$tag" == latest || "$tag" =~ ^[0-9]+(\.[0-9]+)?$ ]]; then
    skopeo list-tags --tls-verify=true --authfile "$auth" "$target" >"$scratch/tags.json"
    jq -er '.Tags[]' "$scratch/tags.json" | python3 -B .github/scripts/check-release-order.py "$primary_tag"
  fi
  echo "Publishing ${image_repo}:${tag} ..."
  skopeo copy --all --preserve-digests --dest-tls-verify=true \
    --dest-authfile "$auth" "oci-archive:$RELEASE_ARCHIVE" "${target}:${tag}"
  skopeo inspect --raw --tls-verify=true --authfile "$auth" "${target}:${tag}" >"$raw"
  [[ "$(manifest_digest)" == "$RELEASE_DIGEST" ]] || die "Remote tag ${tag} digest mismatch."
done

skopeo inspect --raw --tls-verify=true --authfile "$auth" "${target}:${primary_tag}" >"$raw"
[[ "$(manifest_digest)" == "$RELEASE_DIGEST" ]] ||
  die "Remote tag ${image_repo}:${primary_tag} digest mismatch."

skopeo inspect --raw --tls-verify=true --authfile "$auth" "${target}@${RELEASE_DIGEST}" >"$raw"
[[ "$(manifest_digest)" == "$RELEASE_DIGEST" ]] ||
  die "Remote digest ${image_repo}@${RELEASE_DIGEST} could not be read back."

if [[ -n "${GITHUB_OUTPUT:-}" ]]; then
  printf 'image_repo=%s\nimage_digest=%s\n' "$image_repo" "$RELEASE_DIGEST" >>"$GITHUB_OUTPUT"
fi

echo "Published and verified ${image_repo} (${IMAGE_TAGS}) @ ${RELEASE_DIGEST}"
