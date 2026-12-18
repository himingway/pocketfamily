#!/usr/bin/env bash
# Only phase identifiers from this file leave the runner. Do not cat raw logs on failure.
set -euo pipefail
set +x
umask 077
gate=${1:-}
case "$gate" in web-unit|web-e2e|android-watch|android-build|sign-apk) ;; *) exit 2 ;; esac
work=$(mktemp -d "${RUNNER_TEMP:?}/pf-release-gate.XXXXXXXX")
trap 'rm -rf -- "$work"' EXIT
export PF_RELEASE_TEMP="$work" PF_CI_PROGRESS_FILE="$work/phase"
run_gate() {
  case "$gate" in
    web-unit) pnpm test ;;
    web-e2e) pnpm exec playwright test --reporter=dot --trace=off --output="$work/results" ;;
    android-watch) bash apps/android-native/ci/run-real-stack.sh ;;
    android-build) apps/android-native/gradlew -p apps/android-native --no-daemon --console plain \
      :nativecall:test :rtcandroid:testDebugUnitTest :app:assembleRelease ;;
    sign-apk) bash .github/scripts/sign-release-apk.sh ;;
  esac
}
if run_gate >"$work/raw" 2>&1; then
  printf 'Release gate %s: passed.\n' "$gate"
else
  phase=execution
  if [[ "$gate" == android-watch && -s "$PF_CI_PROGRESS_FILE" ]]; then
    # Only emit an exact known stage. Never display XML, logcat, SDP, test data or runner output.
    if IFS= read -r observed <"$PF_CI_PROGRESS_FILE"; then
      case "$observed" in
        fixture-plan|fixture-archive|fixture-media-server|fixture-pocket-source|fixture-signaling-server|fixture-invites|fixture-loopback-tls|fixture-network-bridge|fixture-gradle-instrumentation|fixture-test-results|fixture-media-cleanup) phase="$observed" ;;
      esac
    fi
  fi
  printf '::error::Release gate %s failed at %s.\n' "$gate" "$phase"
  exit 1
fi
