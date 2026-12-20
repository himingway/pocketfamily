#!/usr/bin/env bash
# Local isolated test stack for Android emulator CI (no external servers required).
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"
base="$PWD/apps/android-native/ci"
profile="${PF_TEST_PROFILE:-baseline}"
camera_mode="$profile"
camera_track_budget="${PF_CAMERA_TRACK_BUDGET:-qualified}"
progress() {
  if [[ -n "${PF_CI_PROGRESS_FILE:-}" ]]; then
    printf '%s\n' "$1" >"$PF_CI_PROGRESS_FILE"
  fi
}
progress fixture-plan
case "$profile" in baseline|hevc|handoff|camera|camera-direct|voice-startup|watch-only) ;;
  *) echo 'Unknown fixture profile.' >&2; exit 2 ;;
esac
case "$camera_track_budget" in qualified|mediamtx-default) ;;
  *) echo 'Unknown camera track-gather budget.' >&2; exit 2 ;;
esac
case "$profile" in camera-direct) profile=camera;; esac
scratch=$(mktemp -d "${RUNNER_TEMP:?}/pocketfamily-stack.XXXXXX")
pids=()
previous_standby=
cleanup() {
  local status=$?
  if [[ -n "${previous_standby:-}" ]]; then
    if (( status != 0 )); then
      adb emu gsm status || true
      echo "SIM state: $(adb shell getprop gsm.sim.state)"
      adb shell dumpsys telephony.registry | grep -E '^[[:space:]]*mDataConnection(State|NetworkType)=[0-9-]+[[:space:]]*$' || true
    fi
    adb shell svc wifi enable >/dev/null || true
    if [[ "$previous_standby" == null ]]; then
      adb shell settings delete global mobile_data_always_on >/dev/null || true
    elif [[ "$previous_standby" == 0 || "$previous_standby" == 1 ]]; then
      adb shell settings put global mobile_data_always_on "$previous_standby" || true
    fi
  fi
  if [[ -n "${camera_sampler:-}" ]]; then kill "$camera_sampler" 2>/dev/null || true; fi
  if [[ -n "${voice_sampler:-}" ]]; then kill "$voice_sampler" 2>/dev/null || true; fi
  if [[ "$status" -ne 0 && -f "$scratch/voice-upstream.log" ]]; then
    echo 'Sanitized call path and RTP timeline:'
    tail -n 60 "$scratch/voice-upstream.log"
  fi
  if [[ "$profile" == "watch-only" ]]; then
    adb logcat -d -s PocketWatch:I '*:S' | tail -n 8 || true
  fi
  if [[ "$profile" == "camera" && "$status" -ne 0 ]]; then
    adb logcat -d -t 6000 PocketFamilyCamera:I Camera2Session:V CameraCapturer:V Camera2Camera:V HardwareVideoEncoder:V SoftwareVideoEncoderFactory:V MediaCodec:W CCodec:W AndroidRuntime:E '*:S' | tail -n 180 || true
    if [[ -f "$scratch/browser-camera.log" ]]; then tail -n 30 "$scratch/browser-camera.log"; fi
    grep -Ei 'camera/home|no tracks|deadline|RTP.*(error|invalid)' "$scratch/mtx.log" | grep -v 'no stream is available' | tail -n 20 || true
    if [[ -f "$scratch/camera-upstream.log" ]]; then
      tail -n 24 "$scratch/camera-upstream.log"
    fi
    curl -sf --max-time 2 http://127.0.0.1:19997/v3/webrtcsessions/list |
      jq -c '[.items[] | select(.path == "camera/home") | {state, peerConnectionEstablished, inboundRTPPackets, inboundBytes}]' || true
  fi
  adb reverse --remove tcp:18443 >/dev/null 2>&1 || true
  adb reverse --remove tcp:18444 >/dev/null 2>&1 || true
  for pid in "${pids[@]}"; do kill "$pid" 2>/dev/null || true; done
  wait || true
  rm -rf "$scratch"
}
trap cleanup EXIT

# Prepare the disposable AVD before pairing: enabling data alone does not
# register a cold modem or keep cellular active alongside Wi-Fi.
if [[ "$profile" == handoff ]]; then
  progress fixture-cellular-preflight
  [[ "$(adb get-serialno)" =~ ^emulator-[0-9]+$ ]] || {
    echo 'Handoff setup requires an Android emulator.' >&2; exit 1
  }
  previous_standby=$(adb shell settings get global mobile_data_always_on | tr -d '\r')
  adb shell cmd connectivity airplane-mode disable
  adb emu gsm voice home
  adb emu gsm data home
  adb shell settings put global mobile_data_always_on 1
  adb shell svc data enable
  adb shell svc wifi disable
  # DATA_CONNECTED (2) is a preflight, not the acceptance criterion. The test
  # still requires CELLULAR+INTERNET, two live round trips and RTP recovery.
  deadline=$((SECONDS + 90))
  until adb shell dumpsys telephony.registry |
      grep -E '^[[:space:]]*mDataConnectionState=2[[:space:]]*$' >/dev/null; do
    if (( SECONDS >= deadline )); then
      echo 'No cellular data bearer before handoff; call was not started.' >&2
      exit 1
    fi
    sleep 2
  done
  adb shell svc wifi enable
fi

progress fixture-archive
archive="$scratch/mediamtx.tar.gz"
curl --fail --location --silent --show-error --retry 3   https://github.com/bluenviron/mediamtx/releases/download/v1.22.1/mediamtx_v1.22.1_linux_amd64.tar.gz   --output "$archive"
echo "654fefeaefacec7af6b439ab918cddef24189111a50a6df23ee29aa0c0c31d13  $archive" | sha256sum -c -
tar -xzf "$archive" -C "$scratch" mediamtx
mtx_config="$base/mediamtx.yml"
if [[ "$profile" == "camera" ]]; then
  mtx_config="$scratch/mediamtx.yml"
  sed -E '/^[[:space:]]*webrtcTrackGatherTimeout:/d; s/^logLevel: warn$/logLevel: info/' \
    "$base/mediamtx.yml" >"$mtx_config"
  case "$camera_mode" in
    camera-direct)
      fixture_host=$(hostname -I | awk '{print $1}')
      [[ "$fixture_host" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]]
      # Keep the emulator on its original direct loopback candidate. The
      # Linux browser has a separate host-only bridge on the runner IP.
      sed -i 's/^webrtcLocalUDPAddress:.*$/webrtcLocalUDPAddress: 127.0.0.1:18189/' "$mtx_config"
      ;;
  esac
  # The ordinary CI gate qualifies Camera2 with a 12s track wait. The opt-in
  # diagnostic omits the setting so the pinned MediaMTX's native 2s default
  # is exercised; it still has to pass the full camera assertions.
  if [[ "$camera_track_budget" == qualified ]]; then
    printf '\nwebrtcTrackGatherTimeout: 12s\n' >>"$mtx_config"
  fi
fi
progress fixture-media-server
"$scratch/mediamtx" "$mtx_config" >"$scratch/mtx.log" 2>&1 &
pids+=("$!")
port_ready() {
  local url=$1
  for _ in {1..30}; do
    if curl -fsS --max-time 1 "$url" >/dev/null 2>&1; then return 0; fi
    sleep 1
  done
  return 1
}
if ! port_ready http://127.0.0.1:19997/v3/paths/list; then
  tail -n 32 "$scratch/mtx.log"
  exit 1
fi

# Disposable generated video (no real Pocket or family media). It stays publishing
# while viewers come and go; the separate call hangup must not stop it.
progress fixture-pocket-source
if [[ "$profile" == "hevc" ]]; then
  video_codec=H265
  encoder=(-c:v libx265 -profile:v main -preset ultrafast -tune zerolatency
    -x265-params 'pools=1:frame-threads=1:keyint=30:min-keyint=30:scenecut=0:bframes=0:repeat-headers=1')
else
  video_codec=H264
  encoder=(-c:v libx264 -profile:v baseline -preset ultrafast -tune zerolatency
    -x264-params 'keyint=30:min-keyint=30:scenecut=0:bframes=0')
fi
pocket_args=(-hide_banner -loglevel error -nostdin -re -f lavfi -i 'testsrc2=size=320x240:rate=15'
  -an -pix_fmt yuv420p "${encoder[@]}" -rtsp_transport tcp -f rtsp rtsp://127.0.0.1:18554/live/pocket4)
video_ready=http://127.0.0.1:19997/v3/paths/get/live/pocket4
watch_args=()
if [[ "$profile" == "watch-only" ]]; then
  # Only this isolated profile starts without a publisher. The test controls the
  # lifetime of the same synthetic source as baseline, never its command or URL.
  watch_args=("${pocket_args[@]}")
else
  ffmpeg "${pocket_args[@]}" >"$scratch/pocket-fixture.log" 2>&1 &
  pids+=("$!")
  for _ in {1..15}; do
    if curl -fsS --max-time 2 "$video_ready" 2>/dev/null | jq -e --arg codec "$video_codec" '.ready == true and .tracks == [$codec]' >/dev/null; then break; fi
    sleep 1
  done
  if ! curl -fsS --max-time 2 "$video_ready" | jq -e --arg codec "$video_codec" '.ready == true and .tracks == [$codec]' >/dev/null; then
    tail -n 25 "$scratch/pocket-fixture.log"
    exit 1
  fi
fi

dad_voice_pid=""
if [[ "$profile" == "handoff" ]]; then
  progress fixture-voice-source
  # Media peer runs outside the emulator, so it doesn't follow its radio handoff.
  ffmpeg -hide_banner -loglevel error -nostdin -re -f lavfi -i 'sine=frequency=440:sample_rate=48000' \
    -vn -c:a libopus -ar 48000 -ac 1 -rtsp_transport tcp -f rtsp \
    rtsp://127.0.0.1:18554/call/dad >"$scratch/handoff-dad.log" 2>&1 &
  dad_voice_pid=$!
  pids+=("$dad_voice_pid")
  for _ in {1..15}; do
    if curl -fsS --max-time 2 http://127.0.0.1:19997/v3/paths/get/call/dad 2>/dev/null |
        jq -e '.ready == true and (.tracks | index("Opus") != null)' >/dev/null; then break; fi
    sleep 1
  done
  curl -fsS --max-time 2 http://127.0.0.1:19997/v3/paths/get/call/dad |
    jq -e '.ready == true and (.tracks | index("Opus") != null)' >/dev/null
fi

progress fixture-signaling-server
admin_secret=$(openssl rand -hex 24)
jwt_secret=$(openssl rand -hex 32)
echo "::add-mask::$admin_secret"
echo "::add-mask::$jwt_secret"
camera_env=()
if [[ "$profile" == "camera" ]]; then
  camera_env=(
    MTX_CAMERA_HOME_PUBLISH_USER=camera-home-ci-publish
    MTX_CAMERA_HOME_PUBLISH_PASS=disposable-home-camera-publish
    MTX_CAMERA_HOME_READ_USER=camera-home-ci-read
    MTX_CAMERA_HOME_READ_PASS=disposable-home-camera-read
  )
fi
env "${camera_env[@]}" HOST=127.0.0.1 PORT=13000 DB_PATH="$scratch/fixture.sqlite"   ADMIN_SECRET="$admin_secret" JWT_SECRET="$jwt_secret"   MEDIAMTX_WEBRTC_URL=http://127.0.0.1:18889 MEDIAMTX_API_URL=http://127.0.0.1:19997   MTX_CAMERA_DAD_PUBLISH_USER=camera-dad-ci-publish MTX_CAMERA_DAD_PUBLISH_PASS=disposable-camera-publish   MTX_CAMERA_DAD_READ_USER=camera-dad-ci-read MTX_CAMERA_DAD_READ_PASS=disposable-camera-read   node apps/server/dist/index.js >"$scratch/server.log" 2>&1 &
pids+=("$!")
if ! port_ready http://127.0.0.1:13000/api/health; then
  tail -n 40 "$scratch/server.log"
  exit 1
fi

invite() {
  curl --fail --silent --show-error --max-time 5     -H "x-admin-secret: $admin_secret" -H 'content-type: application/json'     --data "{\"role\":\"$1\",\"ttlSec\":600}" http://127.0.0.1:13000/api/admin/invites |
    jq -er '.code | select(type=="string" and length>=4)'
}
progress fixture-invites
dad=$(invite dad)
home=$(invite home)
app_dad=$(invite dad)
app_home=$(invite home)
handoff_dad=$(invite dad)
handoff_home=$(invite home)
video_home=$(invite home)
lifecycle_args=()
if [[ "$profile" == voice-startup ]]; then
  # Pairing invites are single-use. Give the independent lifecycle test
  # fresh credentials instead of reusing the original screen-off test's.
  lifecycle_dad=$(invite dad)
  lifecycle_home=$(invite home)
  echo "::add-mask::$lifecycle_dad"
  echo "::add-mask::$lifecycle_home"
  lifecycle_args=(
    "-Pandroid.testInstrumentationRunnerArguments.pfStackLifecycleDad=$lifecycle_dad"
    "-Pandroid.testInstrumentationRunnerArguments.pfStackLifecycleHome=$lifecycle_home"
  )
fi
echo "::add-mask::$video_home"
echo "::add-mask::$handoff_dad"
echo "::add-mask::$handoff_home"
echo "::add-mask::$app_dad"
echo "::add-mask::$app_home"
echo "::add-mask::$dad"
echo "::add-mask::$home"

progress fixture-loopback-tls
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -keyout "$scratch/ca.key" -out "$scratch/ca.crt"   -subj '/CN=PocketFamily Emulator Fixture CA' -addext 'basicConstraints=critical,CA:TRUE'   -addext 'keyUsage=critical,keyCertSign,cRLSign' >"$scratch/openssl.log" 2>&1
openssl req -new -newkey rsa:2048 -nodes -keyout "$scratch/tls.key" -out "$scratch/tls.csr"   -subj '/CN=127.0.0.1' >>"$scratch/openssl.log" 2>&1
printf 'subjectAltName=IP:127.0.0.1\nextendedKeyUsage=serverAuth\nbasicConstraints=CA:FALSE\n' >"$scratch/tls.ext"
openssl x509 -req -in "$scratch/tls.csr" -CA "$scratch/ca.crt" -CAkey "$scratch/ca.key"   -CAcreateserial -days 1 -extfile "$scratch/tls.ext" -out "$scratch/tls.crt" >>"$scratch/openssl.log" 2>&1
node "$base/loopback-tls.mjs" "$scratch/tls.crt" "$scratch/tls.key" >"$scratch/tls.log" 2>&1 &
pids+=("$!")
for _ in {1..20}; do
  if curl --cacert "$scratch/ca.crt" -fsS --max-time 1 https://127.0.0.1:18443/api/health >/dev/null 2>&1; then break; fi
  sleep 1
done
curl --cacert "$scratch/ca.crt" -fsS --max-time 3 https://127.0.0.1:18443/api/health >/dev/null
adb reverse tcp:18443 tcp:18443 >/dev/null

progress fixture-network-bridge
fault_key=$(openssl rand -hex 24)
echo "::add-mask::$fault_key"
PF_EMULATOR_NET_KEY="$fault_key" PF_BROWSER_CAMERA_STAMP="$scratch/browser-camera-ready" PF_DIRECT_MEDIA="$([[ "$camera_mode" == camera-direct ]] && echo 1 || echo 0)" node "$base/udp-impairment.mjs" "$scratch/tls.crt" "$scratch/tls.key" "${watch_args[@]}" >"$scratch/net.log" 2>&1 &
pids+=("$!")
for _ in {1..20}; do
  if curl --cacert "$scratch/ca.crt" -fsS --max-time 1 -H "x-pf-emulator-key: $fault_key"     https://127.0.0.1:18444/stats >/dev/null 2>&1; then break; fi
  sleep 1
done
curl --cacert "$scratch/ca.crt" -fsS --max-time 3 -H "x-pf-emulator-key: $fault_key"   https://127.0.0.1:18444/stats >/dev/null
adb reverse tcp:18444 tcp:18444 >/dev/null
ca_b64=$(openssl x509 -in "$scratch/ca.crt" -outform der | base64 -w0)
# Only the disposable .fixture build gets the one-boot CA. The normal Debug APK
# is built separately, has a different package, and does not include this source set.
mkdir -p "$scratch/fixture-res/raw" "$scratch/fixture-res/xml"
cp "$scratch/ca.crt" "$scratch/fixture-res/raw/pf_stack_ca.crt"
cat > "$scratch/fixture-res/xml/pf_fixture_network.xml" <<'XML'
<network-security-config>
    <domain-config cleartextTrafficPermitted="false">
        <domain>127.0.0.1</domain>
        <trust-anchors><certificates src="@raw/pf_stack_ca"/></trust-anchors>
    </domain-config>
</network-security-config>
XML
handoff_class='com.pocketfamily.nativecall.ScreenOffVoiceTest#nativeCallSurvivesEmulatorWifiToCellularAndBack'
watch_class='com.pocketfamily.nativecall.PocketWatchTest'
screen_class='com.pocketfamily.nativecall.ScreenOffVoiceTest#activeNativeCallKeepsSendingRtpWithScreenOffAndStopsOnRemoteHangup'
voice_lifecycle_class='com.pocketfamily.nativecall.ScreenOffVoiceTest#voiceCallLifecycleRecoversACommandAndControlPlaneInterruption'
case "$profile" in
  camera)
    tasks=(:app:connectedFixtureAndroidTest)
    filter=("-Pandroid.testInstrumentationRunnerArguments.class=$screen_class"
            "-Pandroid.testInstrumentationRunnerArguments.pfStackEmulatedCamera=true")
    if [[ "$camera_mode" == "camera" ]]; then
      filter+=("-Pandroid.testInstrumentationRunnerArguments.pfStackWeakCamera=true")
    else
      filter+=("-Pandroid.testInstrumentationRunnerArguments.pfStackBrowserCamera=true")
    fi
    ;;
  watch-only)
    tasks=(:app:connectedFixtureAndroidTest)
    filter=("-Pandroid.testInstrumentationRunnerArguments.class=$watch_class"
            "-Pandroid.testInstrumentationRunnerArguments.pfStackWatchOnly=true")
    ;;
  voice-startup)
    tasks=(:app:connectedFixtureAndroidTest)
    filter=("-Pandroid.testInstrumentationRunnerArguments.class=$screen_class,$voice_lifecycle_class"
            "-Pandroid.testInstrumentationRunnerArguments.pfStackLateVoicePublisher=true")
    ;;
  baseline)
    tasks=(:app:connectedFixtureAndroidTest :rtcandroid:connectedDebugAndroidTest)
    filter=("-Pandroid.testInstrumentationRunnerArguments.notClass=$handoff_class,$watch_class,$voice_lifecycle_class")
    ;;
  handoff)
    tasks=(:app:connectedFixtureAndroidTest)
    filter=("-Pandroid.testInstrumentationRunnerArguments.class=$handoff_class")
    ;;
  hevc)
    tasks=(:app:connectedFixtureAndroidTest :rtcandroid:connectedDebugAndroidTest)
    filter=("-Pandroid.testInstrumentationRunnerArguments.notClass=$handoff_class,$watch_class,$voice_lifecycle_class")
    ;;
  *) echo 'Unknown fixture profile' >&2; exit 2;;
esac
# Capture sanitized snapshots on disposable runners; never retain headers, SDP, or session IDs.
(
  while true; do
    stamp=$(date -u +%T)
    curl -fsS --max-time 1 http://127.0.0.1:19997/v3/webrtcsessions/list 2>/dev/null |
      jq -c --arg t "$stamp" '[.items[] | select(.path == "call/home" or .path == "call/dad") |
        {path, state, peerConnectionEstablished, inboundRTPPackets, inboundBytes}] |
        select(length > 0) | {time:$t, sessions:.}' || true
    sleep 1
  done
) >"$scratch/voice-upstream.log" &
voice_sampler=$!
if [[ "$profile" == "camera" ]]; then
  (
    while true; do
      curl -fsS --max-time 1 http://127.0.0.1:19997/v3/webrtcsessions/list 2>/dev/null |
        jq -c '[.items[] | select(.path == "camera/home") | {state, peerConnectionEstablished, inboundRTPPackets, inboundBytes}] | select(length > 0)' || true
      sleep 1
    done
  ) >"$scratch/camera-upstream.log" &
  camera_sampler=$!
fi
browser_pid=""
if [[ "$camera_mode" == "camera-direct" ]]; then
  progress fixture-browser-launch
  PF_BROWSER_ICE_HOST="$fixture_host" PF_CHROMIUM="$(command -v google-chrome || command -v google-chrome-stable)" \
    timeout --kill-after=5 360 node "$base/native-camera-chromium.mjs" "$scratch/browser-camera-ready" \
    >"$scratch/browser-camera.log" 2>&1 &
  browser_pid=$!
  pids+=("$browser_pid")
  for _ in {1..55}; do
    [[ -s "$scratch/browser-camera-ready.launched" ]] && break
    kill -0 "$browser_pid" 2>/dev/null || { tail -n 30 "$scratch/browser-camera.log"; exit 1; }
    sleep 1
  done
  if [[ ! -s "$scratch/browser-camera-ready.launched" ]]; then
    tail -n 30 "$scratch/browser-camera.log"
    exit 1
  fi
fi
progress fixture-gradle-instrumentation
apps/android-native/gradlew -p apps/android-native --no-daemon --continue --console plain \
  "${tasks[@]}" "${filter[@]}" "${lifecycle_args[@]}" \
  -Pandroid.testInstrumentationRunnerArguments.pfStackVideoHome="$video_home" \
  -Pandroid.testInstrumentationRunnerArguments.pfStackVideoCodec="$video_codec" \
  -Pandroid.testInstrumentationRunnerArguments.pfStackHandoffDad="$handoff_dad" \
  -Pandroid.testInstrumentationRunnerArguments.pfStackHandoffHome="$handoff_home" \
  -PpfFixtureRes="$scratch/fixture-res" \
  -Pandroid.testInstrumentationRunnerArguments.pfStackAppDad="$app_dad" \
  -Pandroid.testInstrumentationRunnerArguments.pfStackAppHome="$app_home" \
  -Pandroid.testInstrumentationRunnerArguments.pfStackOrigin=https://127.0.0.1:18443 \
  -Pandroid.testInstrumentationRunnerArguments.pfStackCa="$ca_b64" \
  -Pandroid.testInstrumentationRunnerArguments.pfStackDad="$dad" \
  -Pandroid.testInstrumentationRunnerArguments.pfStackHome="$home" \
  -Pandroid.testInstrumentationRunnerArguments.pfStackFaultKey="$fault_key"
if [[ -n "$browser_pid" ]]; then
  progress fixture-browser-receive
  wait "$browser_pid" || { tail -n 30 "$scratch/browser-camera.log"; exit 1; }
  cat "$scratch/browser-camera.log"
fi
progress fixture-test-results
python3 - "$profile" <<'PY'
import sys
from pathlib import Path
from xml.etree import ElementTree as ET
required = {
    "rtcandroid": ("twoPairedNativeRolesExchangeRtpViaRealMediaMtxAndHangup",
                   "decodesChangingPocketVideoAndDeletesOnlyItsWhepSession"),
    "app": ("activeNativeCallKeepsSendingRtpWithScreenOffAndStopsOnRemoteHangup",),
}
if sys.argv[1] == "camera":
    required = {"app": ("activeNativeCallKeepsSendingRtpWithScreenOffAndStopsOnRemoteHangup",)}
if sys.argv[1] == "voice-startup":
    required = {"app": ("activeNativeCallKeepsSendingRtpWithScreenOffAndStopsOnRemoteHangup",
                        "voiceCallLifecycleRecoversACommandAndControlPlaneInterruption")}
if sys.argv[1] == "watch-only":
    required = {"app": ("pairedHomeCanWatchLatePocketAndReopenWithoutCapturePermissions",)}
if sys.argv[1] == "handoff":
    required = {"app": ("nativeCallSurvivesEmulatorWifiToCellularAndBack",)}
for module, names in required.items():
    root = Path(f"apps/android-native/{module}/build/outputs/androidTest-results")
    for name in names:
        cases = [t for p in root.rglob("TEST-*.xml") for t in ET.parse(p).iter("testcase")
                 if t.attrib.get("name") == name]
        assert len(cases) == 1 and not any(cases[0].find(k) is not None for k in ("failure","error","skipped")), f"{name} must run and pass"
PY
progress fixture-media-cleanup
if [[ -n "$dad_voice_pid" ]]; then
  kill "$dad_voice_pid"
  wait "$dad_voice_pid" 2>/dev/null || true
fi
# Hangup must also leave no active media path in the isolated upstream process.
for _ in {1..18}; do
  if curl -fsS --max-time 2 http://127.0.0.1:19997/v3/paths/list |
    jq -e '(.items | type == "array") and
      ([.items[] | select(.name == "call/dad" or .name == "call/home" or .name == "camera/dad" or .name == "camera/home") | .ready] | all(. == false))' >/dev/null; then
    curl -fsS --max-time 2 "$video_ready" | jq -e '.ready == true' >/dev/null
    # A confirmed viewer DELETE must leave no real MediaMTX WHEP viewer behind.
    curl -fsS --max-time 2 http://127.0.0.1:19997/v3/webrtcsessions/list |
      jq -e '(.items | type == "array") and ([.items[] | select(.path == "live/pocket4")] | length == 0)' >/dev/null
    echo "Voice paths are inactive; Pocket $video_codec publisher is still ready with no WHEP viewers."
    exit 0
  fi
  sleep 1
done
echo 'MediaMTX still reports an active test call path after hangup.' >&2
exit 1

