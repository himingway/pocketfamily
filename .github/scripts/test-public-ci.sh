#!/usr/bin/env bash
set -euo pipefail
umask 077

script=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)/public-ci.sh
scratch=$(mktemp -d)
trap 'rm -rf -- "$scratch"' EXIT
export RUNNER_TEMP="$scratch"
export ANDROID_HOME="$scratch/sdk"
mkdir -p "$ANDROID_HOME/cmdline-tools/latest/bin" "$ANDROID_HOME/build-tools/35.0.0"
cat >"$ANDROID_HOME/cmdline-tools/latest/bin/apkanalyzer" <<'SH'
#!/usr/bin/env bash
printf '%s\n' "${MOCK_APK_ID:-com.pocketfamily.nativeapp}"
echo 'private analyzer detail' >&2
exit "${MOCK_ANALYZER_EXIT:-0}"
SH
cat >"$ANDROID_HOME/build-tools/35.0.0/apksigner" <<'SH'
#!/usr/bin/env bash
echo 'private signer detail' >&2
exit "${MOCK_SIGNER_EXIT:-0}"
SH
chmod +x "$ANDROID_HOME/cmdline-tools/latest/bin/apkanalyzer" "$ANDROID_HOME/build-tools/35.0.0/apksigner"
cd "$scratch"
apk=apps/android-native/app/build/outputs/apk/debug/app-debug.apk
mkdir -p "$(dirname "$apk")"
make_apk() {
  python3 - "$apk" "$1" <<'PY'
import sys
from zipfile import ZipFile

with ZipFile(sys.argv[1], "w") as apk:
    apk.writestr(sys.argv[2], b"synthetic stub")
PY
}

reject() {
  local phase=$1 output
  shift
  if output=$(env "$@" bash "$script" native-debug-identity 2>&1); then
    echo "APK identity gate unexpectedly accepted: $phase" >&2
    exit 1
  fi
  grep -Fxq "Public validation phase: $phase." <<<"$output"
  ! grep -Fq 'private ' <<<"$output" || return 1
}

reject apk-file
: >"$apk"
reject apk-file
make_apk AndroidManifest.xml
output=$(bash "$script" native-debug-identity 2>&1)
[[ "$output" == 'native-debug-identity: passed.' ]]
reject apk-application-id MOCK_APK_ID=com.pocketfamily.nativeapp.fixture
reject apk-application-id MOCK_ANALYZER_EXIT=3
reject apk-signature MOCK_SIGNER_EXIT=4
printf 'Not a ZIP archive.\n' >"$apk"
reject apk-zip-entries
make_apk res/raw/pf_stack_ca.crt
reject apk-fixture-resources
make_apk res/xml/PF_FIXTURE_NETWORK.xml
reject apk-fixture-resources

# The label supplied by a subprocess must match a fixed reviewed value.
if output=$(bash "$script" native-ffmpeg bash -c +  'printf "private arbitrary diagnostic\n" >"$PF_CI_PROGRESS_FILE"; echo "private raw log"; exit 1' 2>&1); then
  echo 'Failing stage unexpectedly passed.' >&2
  exit 1
fi
[[ "$output" == '::error title=Public fixture validation::native-ffmpeg did not complete successfully (exit 1; raw output not published).' ]]
if output=$(bash "$script" native-build bash -c \
  'echo "> Task :app:compileDebugKotlin FAILED"; echo "private compiler detail"; exit 1' 2>&1); then
  echo 'Failing Gradle stage unexpectedly passed.' >&2
  exit 1
fi
grep -Fxq 'Gradle failure category: compilation or packaging.' <<<"$output"
! grep -Eq 'compileDebugKotlin|private compiler detail' <<<"$output" || exit 1
echo 'CI gate regression tests: passed.'
