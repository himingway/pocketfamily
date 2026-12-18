#!/usr/bin/env bash
set -euo pipefail
set +x
: "${PF_RELEASE_TEMP:?private gate folder required}"
for var in ANDROID_KEYSTORE_BASE64 ANDROID_KEYSTORE_PASSWORD ANDROID_KEY_ALIAS ANDROID_KEY_PASSWORD; do
  [[ -n "${!var:-}" ]] || { echo "::error::Missing required signing secret: $var"; exit 1; }
done
keystore="$PF_RELEASE_TEMP/signing-store"
trap 'rm -f -- "$keystore"' EXIT
umask 077
printf '%s' "$ANDROID_KEYSTORE_BASE64" | tr -d '[:space:]' | base64 --decode >"$keystore"

mkdir -p dist-release
apk_name="pocketfamily-android-${RELEASE_TAG}.apk"
tools="$ANDROID_HOME/build-tools/35.0.0"
"$tools/apksigner" sign --ks "$keystore" --ks-key-alias "$ANDROID_KEY_ALIAS" \
  --ks-pass env:ANDROID_KEYSTORE_PASSWORD --key-pass env:ANDROID_KEY_PASSWORD \
  --v4-signing-enabled false --out "dist-release/$apk_name" \
  "unsigned-release/pocketfamily-android-${RELEASE_TAG}-unsigned.apk"
bash .github/scripts/verify-apk.sh "dist-release/$apk_name" --release-signed
(cd dist-release && sha256sum "$apk_name" > SHA256SUMS.txt)
apk_sha256=$(awk '{print $1}' dist-release/SHA256SUMS.txt)
{
  echo "apk_name=$apk_name"
  echo "apk_sha256=$apk_sha256"
} >> "$GITHUB_OUTPUT"
