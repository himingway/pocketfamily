#!/usr/bin/env bash
set -euo pipefail
export LC_ALL=C

if [[ $# -ne 2 ]]; then
  echo "Usage: $0 <apk-path> <--signed|--unsigned>" >&2
  exit 2
fi

apk=$1
mode=$2
expected_id="com.pocketfamily.nativeapp"

if [[ "$mode" != "--signed" && "$mode" != "--unsigned" ]]; then
  echo "ERROR: Mode must be --signed or --unsigned, got: $mode" >&2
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

version_name=$("$apkanalyzer" manifest version-name "$apk" 2>/dev/null || echo "unknown")
version_code=$("$apkanalyzer" manifest version-code "$apk" 2>/dev/null || echo "unknown")

if [[ "$mode" == "--signed" ]]; then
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
