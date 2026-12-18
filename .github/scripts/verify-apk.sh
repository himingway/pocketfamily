#!/usr/bin/env bash
set -euo pipefail
export LC_ALL=C

if [[ $# -ne 2 ]]; then
  echo "Usage: $0 <apk-path> <--signed|--unsigned|--release-signed>" >&2
  exit 2
fi

apk=$1
mode=$2
expected_id="com.pocketfamily.nativeapp"

if [[ "$mode" != "--signed" && "$mode" != "--release-signed" && "$mode" != "--unsigned" ]]; then
  echo "ERROR: Mode must be --signed, --unsigned or --release-signed, got: $mode" >&2
  exit 2
fi

if [[ ! -s "$apk" ]]; then
  echo "ERROR: APK file is missing or empty: $apk" >&2
  exit 1
fi

apkanalyzer="${ANDROID_HOME:?ANDROID_HOME must be set}/cmdline-tools/latest/bin/apkanalyzer"
apksigner="${ANDROID_HOME}/build-tools/35.0.0/apksigner"

app_id=$("$apkanalyzer" manifest application-id "$apk")
if [[ "$app_id" != "$expected_id" ]]; then
  echo "ERROR: Unexpected applicationId '$app_id' (expected '$expected_id')." >&2
  exit 1
fi

version_name=$("$apkanalyzer" manifest version-name "$apk")
version_code=$("$apkanalyzer" manifest version-code "$apk")
if [[ -n "${PF_VERSION_NAME:-}" || -n "${PF_VERSION_CODE:-}" || "$mode" == "--release-signed" ]]; then
  [[ "$version_name" == "${PF_VERSION_NAME:?expected release versionName is required}" &&
     "$version_code" == "${PF_VERSION_CODE:?expected release versionCode is required}" ]] || {
    echo 'ERROR: APK manifest version does not match requested release.' >&2; exit 1;
  }
fi

if [[ "$mode" == "--release-signed" ]]; then
  # Pinned to the signer of the published v0.1.1 APK (see docs/release.md).
  expected_cert=8c205c7c9d7ef806bbc62103b850ff6dac5449066307378ca8d2014b87e93fe5
  certs=$("$apksigner" verify --print-certs "$apk")
  digests=$(sed -nE 's/^Signer #[0-9]+ certificate SHA-256 digest: ([[:xdigit:]]{64})$/\1/p' <<<"$certs")
  [[ "${digests,,}" == "$expected_cert" ]] || {
    echo 'ERROR: APK signer differs from the published PocketFamily upgrade identity.' >&2; exit 1;
  }
elif [[ "$mode" == "--signed" ]]; then
  "$apksigner" verify "$apk"
else
  if "$apksigner" verify "$apk" >/dev/null 2>&1; then
    echo "ERROR: Expected an unsigned APK, but '$apk' carries a signature." >&2
    exit 1
  fi
fi

entries=$(python3 -B - "$apk" <<'PY'
import sys
from zipfile import ZipFile

with ZipFile(sys.argv[1], "r") as zf:
    for name in zf.namelist():
        print(name)
PY
)
case "${entries,,}" in
  *pf_stack_ca*|*pf_fixture_network*)
    echo "ERROR: APK '$apk' contains test-only fixture trust resources." >&2
    exit 1
    ;;
esac

echo "Verified APK: $apk (id=$app_id, versionName=$version_name, versionCode=$version_code, mode=${mode#--})"
