#!/usr/bin/env bash
set -euo pipefail
umask 077
export LC_ALL=C
die() { printf '::error::%s\n' "$1" >&2; exit 1; }

[[ "${GITHUB_ACTIONS:-}" == true && "${GITHUB_REPOSITORY_ID:-}" == 1498934142 &&
   "${GITHUB_EVENT_NAME:-}" == workflow_dispatch && "${GITHUB_REF:-}" == refs/heads/main &&
   "${PF_CONFIRM_PUSH:-}" == true && "${GITHUB_SHA:-}" =~ ^[0-9a-f]{40}$ ]] ||
  die 'Private publication requires the approved manual main-branch job.'
[[ "${RELEASE_ARCHIVE:-}" == "$RUNNER_TEMP"/pf-acr.*/image.tar &&
   -f "$RELEASE_ARCHIVE" && ! -L "$RELEASE_ARCHIVE" &&
   "${RELEASE_CHECKSUM:-}" =~ ^[0-9a-f]{64}$ &&
   "${RELEASE_DIGEST:-}" =~ ^sha256:[0-9a-f]{64}$ ]] ||
  die 'Missing or invalid previously tested candidate.'
[[ "$(sha256sum "$RELEASE_ARCHIVE" | cut -d ' ' -f 1)" == "$RELEASE_CHECKSUM" ]] ||
  die 'Candidate archive changed after its smoke test.'

[[ "${ACR_REGISTRY:-}" =~ ^[a-z0-9-]+(\.[a-z0-9-]+)*\.aliyuncs\.com$ &&
   "${ACR_NAMESPACE:-}" =~ ^[a-z0-9]+([._-][a-z0-9]+)*$ &&
   -n "${ACR_USERNAME:-}" && "$ACR_USERNAME" != *:* && -n "${ACR_PASSWORD:-}" ]] ||
  die 'Required GitHub environment secrets are missing or invalid.'
scratch=$(mktemp -d "$RUNNER_TEMP/pf-acr-auth.XXXXXXXX")
trap 'rm -rf "$scratch"' EXIT
auth="$scratch/auth.json"
raw="$scratch/manifest.json"
log="$scratch/registry.log"

# Use a private, ephemeral auth file. Password and username never become
# command arguments, and nothing derived from either is printed or exported.
if ! python3 -B - "$auth" >"$log" 2>&1 <<'PY'
import base64
import json
import os
import sys

pair = (os.environ["ACR_USERNAME"] + ":" + os.environ["ACR_PASSWORD"]).encode()
with open(sys.argv[1], "x", encoding="utf-8") as out:
    json.dump({"auths": {os.environ["ACR_REGISTRY"]: {"auth": base64.b64encode(pair).decode()}}}, out)
PY
then
  die 'Could not prepare local release authentication.'
fi
target="docker://$ACR_REGISTRY/$ACR_NAMESPACE/pocketfamily"
unset ACR_USERNAME ACR_PASSWORD ACR_REGISTRY ACR_NAMESPACE
tag="sha-$GITHUB_SHA"

manifest_digest() { printf 'sha256:%s' "$(sha256sum "$raw" | cut -d ' ' -f 1)"; }

# Never overwrite an existing tag with a different image. An unknown or
# unauthorized registry response is not accepted as proof the tag is absent.
if skopeo inspect --raw --tls-verify=true --authfile "$auth" "$target:$tag" >"$raw" 2>"$log"; then
  [[ "$(manifest_digest)" == "$RELEASE_DIGEST" ]] ||
    die 'The commit tag exists with a different digest. No overwrite was attempted.'
else
  grep -Eiq '(^|[[:space:][:punct:]])manifest(_|[[:space:]])unknown([[:space:][:punct:]]|$)' "$log" ||
    die 'Could not establish that the commit tag is absent. No push was attempted.'
  if ! skopeo copy --all --preserve-digests --dest-tls-verify=true \
    --dest-authfile "$auth" "oci-archive:$RELEASE_ARCHIVE" "$target:$tag" >"$log" 2>&1; then
    die 'Private registry publication failed; no registry response was exposed.'
  fi
fi

if ! skopeo inspect --raw --tls-verify=true --authfile "$auth" "$target:$tag" >"$raw" 2>"$log" ||
   [[ "$(manifest_digest)" != "$RELEASE_DIGEST" ]]; then
  die 'Private tag read-back did not match the tested digest.'
fi
if ! skopeo inspect --raw --tls-verify=true --authfile "$auth" "$target@$RELEASE_DIGEST" >"$raw" 2>"$log" ||
   [[ "$(manifest_digest)" != "$RELEASE_DIGEST" ]]; then
  die 'The tested image digest was not independently readable in the private registry.'
fi

printf 'Verified private image tag %s, digest %s.\n' "$tag" "$RELEASE_DIGEST"
if [[ -n "${GITHUB_STEP_SUMMARY:-}" ]]; then
  printf 'Verified private image tag %s and digest %s.\n' "$tag" "$RELEASE_DIGEST" >>"$GITHUB_STEP_SUMMARY"
fi
