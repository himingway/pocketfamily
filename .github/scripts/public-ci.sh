#!/usr/bin/env bash
set -euo pipefail
umask 077
stage=$1
shift

# Raw process output, instrumented test XML, Playwright traces and ephemeral
# media/control logs are never attached or printed by this workflow.
capture=$(mktemp "$RUNNER_TEMP/pocketfamily-public-ci.XXXXXXXX")
trap 'rm -f -- "$capture"' EXIT
status=0
case "$stage" in
  native-debug-identity)
    (
      apk=apps/android-native/app/build/outputs/apk/debug/app-debug.apk
      test -s "$apk"
      id=$("$ANDROID_HOME/cmdline-tools/latest/bin/apkanalyzer" manifest application-id "$apk")
      test "$id" = "com.pocketfamily.nativeapp"
      "$ANDROID_HOME/build-tools/35.0.0/apksigner" verify "$apk"
      entries=$(unzip -Z1 "$apk")
      ! grep -Eiq 'pf_stack_ca|pf_fixture_network' <<<"$entries"
    ) >"$capture" 2>&1 || status=$?
    ;;
  native-stack|native-build|native-server-install|native-server-build|native-chromium-install|\
  web-install|web-typecheck|web-unit|web-build|web-cli|web-chromium-install|web-e2e)
    "$@" >"$capture" 2>&1 || status=$?
    ;;
  *) echo 'Unexpected validation stage.' >&2; exit 2 ;;
esac

# Emit only fixed, reviewed labels. Never pass a raw log line or XML value to
# Actions, even if a test changes its assertion text in a future revision.
if [[ "$stage" == "native-build" && "$status" -eq 0 ]]; then
  python3 -B .github/scripts/check-test-results.py jvm || status=$?
elif [[ "$stage" == "native-stack" ]]; then
  report_status=0
  python3 -B .github/scripts/check-test-results.py "$PF_TEST_PROFILE" || report_status=$?
  if grep -Eq '^Voice paths are inactive; Pocket H26[45] publisher is still ready with no WHEP viewers\.$' "$capture"; then
    echo 'Local media cleanup check: passed.'
  else
    echo 'Local media cleanup check: not confirmed.'
    if [[ "$status" -eq 0 ]]; then status=1; fi
  fi
  if [[ "$status" -eq 0 ]]; then status=$report_status; fi
fi

if [[ "$status" -ne 0 ]]; then
  printf '::error title=Public fixture validation::%s did not complete successfully (exit %s; raw output not published).\n' "$stage" "$status"
  exit "$status"
fi
printf '%s: passed.\n' "$stage"
