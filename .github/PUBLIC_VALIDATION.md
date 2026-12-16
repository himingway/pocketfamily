# Public validation only

This snapshot has no shipment, registry, or deployment pipeline. It does not need
repository secrets, a home server or a signed-in phone. Do not add production
credentials, domains, private configuration, historical artifacts or logs.

After reviewing the snapshot contents, manually select **Actions → Verify public
test snapshot → Run workflow → main**. Uploading source does not start it. The
workflow uses eight standard GitHub-hosted Ubuntu jobs: one Chromium/Web job and
seven independent Android API 35 x86_64 emulator profiles. Hardware acceleration
is checked before emulator startup. The camera-direct profile uses the disposable
runner interface for its Chromium-to-test-fixture bridge, not an external camera
or NAT path. Other endpoints are localhost or the emulator's host alias.

- `baseline` / `hevc`: two-way RTP, playback, teardown, one-way failure controls,
  signaling identity checks.
- `handoff`: emulator Wi-Fi and cellular switch with real RTP.
- `camera` / `camera-direct`: emulated Camera2 with isolated MediaMTX; includes
  packet loss/blackout or an independent Chromium receiver, respectively.
- `voice-startup`: delayed peer media, stale permission consent and offline
  hangup including an unbound service and later reconnect.
- `watch-only`: late synthetic Pocket video, rendering, cancel, foreground
  reopen and no microphone/camera capture permissions.

JVM tests and the normal debug app and test APKs build separately from the emulator media tests.
The normal Debug APK is signature/application-ID checked, not published or
instrumented by this workflow. Media tests run against a distinct `.fixture`
package with a temporary loopback test CA. The certificate, private keys, and
raw test output stay on the disposable runner. Raw logs, traces, reports, APKs
and build records are not attached; public logs expose only approved test labels
and status, plus normal CI tooling setup output.

Passing this workflow does not verify real microphones, echo, physical camera
sensors, Bluetooth headsets, carrier handoffs, or a user's NAS deployment. If a
check fails and the fixed labels do not explain it, reproduce on a trusted
runner and examine raw diagnostics there, not on a public run.
