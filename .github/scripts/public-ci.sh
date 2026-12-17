#!/usr/bin/env bash
set -euo pipefail
umask 077
export LC_ALL=C
stage=$1
shift

# Raw process output, instrumented test XML, Playwright traces and ephemeral
# media/control logs are never attached or printed by this workflow.
capture=$(mktemp "$RUNNER_TEMP/pocketfamily-public-ci.XXXXXXXX")
progress_file=
trap 'rm -f -- "$capture"; if [[ -n "$progress_file" ]]; then rm -f -- "$progress_file"; fi' EXIT
progress_file=$(mktemp "$RUNNER_TEMP/pocketfamily-ci-progress.XXXXXXXX")
export PF_CI_PROGRESS_FILE="$progress_file"

progress() { printf '%s\n' "$1" >"$progress_file"; }

verify_normal_debug() {
  local apk=apps/android-native/app/build/outputs/apk/debug/app-debug.apk
  local id entries
  # The caller captures the exit status with ||, which disables Bash errexit
  # inside this function. Every required check must explicitly short-circuit.
  progress apk-file
  [[ -s "$apk" ]] || return 1
  progress apk-application-id
  id=$("$ANDROID_HOME/cmdline-tools/latest/bin/apkanalyzer" manifest application-id "$apk") || return 1
  [[ "$id" == com.pocketfamily.nativeapp ]] || return 1
  progress apk-signature
  "$ANDROID_HOME/build-tools/35.0.0/apksigner" verify "$apk" || return 1
  progress apk-zip-entries
  entries=$(unzip -Z1 "$apk") || return 1
  progress apk-fixture-resources
  case "${entries,,}" in
    *pf_stack_ca*|*pf_fixture_network*) return 1 ;;
  esac
  return 0
}

status=0
case "$stage" in
  native-debug-identity)
    verify_normal_debug >"$capture" 2>&1 || status=$?
    ;;
  native-stack|native-build|native-ffmpeg|native-server-install|native-server-build|native-chromium-install|\
  web-install|web-typecheck|web-unit|web-build|web-cli|web-chromium-install|web-e2e)
    "$@" >"$capture" 2>&1 || status=$?
    ;;
  *) echo 'Unexpected validation stage.' >&2; exit 2 ;;
esac

# Emit only fixed, reviewed labels. Never pass a raw log line or XML value to
# Actions, even if a test changes its assertion text in a future revision.
phase=$(<"$progress_file")
if [[ "$stage" == "native-build" && "$status" -eq 0 ]]; then
  python3 -B .github/scripts/check-test-results.py jvm || status=$?
elif [[ "$stage" == "web-e2e" ]]; then
  report_status=0
  python3 -B .github/scripts/check-web-e2e-results.py "$progress_file" || report_status=$?
  if [[ "$status" -eq 0 ]]; then status=$report_status; fi
elif [[ "$stage" == "native-stack" ]]; then
  report_status=0
  case "$phase" in
    fixture-gradle-instrumentation|fixture-browser-receive|fixture-test-results|fixture-media-cleanup)
      python3 -B .github/scripts/check-test-results.py "$PF_TEST_PROFILE" || report_status=$?
      ;;
    *) report_status=1 ;;
  esac
  if grep -Eq '^Voice paths are inactive; Pocket H26[45] publisher is still ready with no WHEP viewers\.$' "$capture"; then
    echo 'Local media cleanup check: passed.'
  else
    echo 'Local media cleanup check: not confirmed.'
    if [[ "$status" -eq 0 ]]; then status=1; fi
  fi
  if [[ "$status" -eq 0 ]]; then status=$report_status; fi
elif [[ "$stage" == "native-ffmpeg" && "$status" -eq 0 ]]; then
  case "$phase" in
    ffmpeg-host-ready) echo 'FFmpeg: hosted binary provides all required codecs.' ;;
    ffmpeg-fallback-ready) echo 'FFmpeg: apt fallback provides all required codecs.' ;;
    *) status=1 ;;
  esac
fi

if [[ "$status" -ne 0 ]]; then
  if [[ "$stage" == native-build || "$stage:$phase" == native-stack:fixture-gradle-instrumentation ]]; then
    # Gradle's plain-console task status lets us separate these cases without
    # printing task lines, assertion text, filesystem paths or URLs.
    if grep -Eiq '^[[:space:]]*(> )?Could not resolve (all |the )' "$capture"; then
      echo 'Gradle failure category: dependency resolution.'
    fi
    if grep -Eq '^> Task :(app|nativecall|rtcandroid):(compile|kapt|ksp|merge|process|dex|package|validateSigning|assemble)[[:alnum:]]* FAILED$' "$capture"; then
      echo 'Gradle failure category: compilation or packaging.'
    fi
    if grep -Eq '^> Task :(app|nativecall|rtcandroid):test[[:alnum:]]* FAILED$' "$capture"; then
      echo 'Gradle failure category: JVM tests.'
    fi
    if grep -Eq '^> Task :(app|nativecall|rtcandroid):connected[[:alnum:]]*AndroidTest FAILED$' "$capture"; then
      echo 'Gradle failure category: device instrumentation.'
    fi
  fi
  case "$stage:$phase" in
    native-debug-identity:apk-file|native-debug-identity:apk-application-id|\
    native-debug-identity:apk-signature|native-debug-identity:apk-zip-entries|\
    native-debug-identity:apk-fixture-resources|native-ffmpeg:ffmpeg-host-check|\
    native-ffmpeg:ffmpeg-apt-update|native-ffmpeg:ffmpeg-apt-install|\
    native-ffmpeg:ffmpeg-fallback-check|native-stack:fixture-plan|\
    native-stack:fixture-archive|native-stack:fixture-media-server|\
    native-stack:fixture-pocket-source|native-stack:fixture-voice-source|\
    native-stack:fixture-signaling-server|native-stack:fixture-invites|\
    native-stack:fixture-loopback-tls|native-stack:fixture-network-bridge|\
    native-stack:fixture-browser-launch|native-stack:fixture-gradle-instrumentation|\
    native-stack:fixture-browser-receive|native-stack:fixture-test-results|\
    native-stack:fixture-media-cleanup)
      printf 'Public validation phase: %s.\n' "$phase"
      ;;
  esac
  printf '::error title=Public fixture validation::%s did not complete successfully (exit %s; raw output not published).\n' "$stage" "$status"
  exit "$status"
fi
printf '%s: passed.\n' "$stage"
