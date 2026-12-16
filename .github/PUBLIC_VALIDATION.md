# Public tests and build verification

The public PR tests and `main` Docker smoke workflow use disposable hosted
runners. They need no ACR credentials, home server, production configuration,
or signed-in phone. They do not upload images, APKs, raw logs, or build records.

On ordinary PRs into `main`, the test plan checks the full synthetic merge diff.
Web, server, shared packages, WebRTC, and test changes run the affected Web
checks (typecheck, unit, build and Chromium). Android presentation-only edits
to the small call text helper or exact string/color/dimension resources run
`baseline` and `watch-only` together, including the normal Android JVM and build
checks. They avoid a second emulator wave. Other native code or tests, call and
media behavior, shared/backend changes, toolchain, CI, or mixed changes requiring
Android run all seven emulator profiles. Documentation-only changes recognized
by CI skip both suites and say so rather than claiming a test pass. New commits
cancel superseded PR runs. Fork PRs may require approval. Changes in
`MainActivity` and `PocketPreviewPanel` stay full because those files own app
and media lifecycle. Extracting genuinely pure presentation code can make a
future helper eligible after review.

To run both test suites explicitly, use **Actions → Verify public test snapshot
→ Run workflow → main**. Always use the full set before treating an Android APK
as ready for release; a focused green check is not release acceptance.
For Docker-affecting updates to `main`, the separate
**Public Docker smoke on main** workflow builds and locally runs Linux amd64
and arm64 images. It checks the packaged API and PWA, discards the candidate,
and never publishes it. See [private ACR release](ACR_RELEASE.md) for the
separate, manual-only publishing workflow.

The camera-direct profile uses a disposable runner interface for its
Chromium-to-fixture bridge, not a real camera or WAN path. Other media endpoints
are localhost or the emulator's host alias.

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
