# PocketFamily Android

The Kotlin app uses native Android UI and libwebrtc for media. It requires Android 9 or newer (API 28); the project compiles against SDK 36. The Gradle wrapper and pinned dependencies are in this directory.

Run the JVM tests and build an unsigned-for-release debug target with JDK 17 and Android SDK 36:

```sh
./gradlew :nativecall:test :rtcandroid:testDebugUnitTest :app:assembleDebug
```

The CI workflow uses isolated localhost services and an Android API 35 emulator to cover baseline voice, network handoff, HEVC, Camera2, browser camera playback, delayed voice startup and watch-only playback. It is not a physical-device acceptance run or a production deployment. The `fixture` variant, test certificate and synthetic credentials are for tests only.

## Watch Pocket 4

On the paired home screen, tap **观看 Pocket 4**, then **全屏**. Fullscreen fills the usable screen while keeping Android status/navigation and system Back available. It follows system rotation (turn off Android rotation lock for landscape). The video preserves its aspect ratio; some streams leave black bars. Tap **退出全屏** or use Android Back to return without restarting the viewer or an ongoing voice call. Watching keeps the visible screen awake without requesting microphone or camera access. Pressing Home stops the foreground preview; tap **观看 Pocket 4** again to resume after returning.

The isolated watch-only case checks the system-inset viewport, an actual tap on the landscape exit, moving pixels, the same MediaMTX reader across fullscreen/back and rotation, no capture permissions, and viewer cleanup when leaving. The baseline voice case also checks consecutive RTP while toggling fullscreen.

## Phone video during a voice call

Call and answer using **Voice** first. On either phone use **开启视频** to share
that phone's camera and view the other's; the other person also chooses
**开启视频** to send their own picture. **只看对方** doesn't request camera
permission or turn on the other phone's camera. Video is foreground-only:
turning it off, leaving the screen, changing calls or hanging up stops the
camera/viewer. Call audio and Pocket 4 use separate sessions and aren't restarted
when video is switched, fails or is unavailable.

Both directions require a PocketFamily server that serves the separate
`/api/rtc/{whip,whep}/camera/{dad,home}` routes and valid video-only MediaMTX
paths `camera/dad` and `camera/home`. Set all four variables for each role:
`MTX_CAMERA_{DAD|HOME}_PUBLISH_USER`, `MTX_CAMERA_{DAD|HOME}_PUBLISH_PASS`,
`MTX_CAMERA_{DAD|HOME}_READ_USER`, and `MTX_CAMERA_{DAD|HOME}_READ_PASS`.
Use distinct least-privilege MediaMTX accounts granting only publish or read
on the corresponding camera path, not the admin account or the voice path.
An unconfigured route does not enable a camera; older servers still carry voice
and Pocket video. A browser peer needs the updated web client to **send** via
these paths. The current server starts a voice call when either peer reports
that it uses native voice signaling. Android can also answer the older web
video and external-camera presets as audio on the same call; neither route
starts the Android camera without a separate tap.

If the app restarts while the server still has a call, Android offers to end
it or restore voice explicitly. Restored voice starts muted. The app rings
for an incoming call while visible. The microphone service protects an
already-approved call; it does not wake an idle app to ring in the background.
Lock-screen incoming calls need a separately provisioned native push channel.

The isolated camera fixture checks an authenticated synthetic opposite role's
WHEP video rendering in the app before granting Android camera permission, then
checks frames from the virtual Camera2 at the opposite receiver in the same
call. Chromium coverage relays both real synthetic video tracks through the
mock MediaMTX while checking continued voice RTP. Neither fixture establishes
hardware camera, iPhone Safari, lock-screen video or field network compatibility.

The two Android Camera2 profiles use MediaMTX v1.22.1 with
`webrtcTrackGatherTimeout: 12s`; the stock setting for that version is 2s.
On slower startup, a locally captured frame or a connected WHIP session does
not prove that MediaMTX has recognized a usable video track. If a deployment
reports camera publishing but the other phone still sees no picture, first
check the separate routes and accounts above, then verify the camera path
becomes ready and the opposite role can render it. Check the deployment's
MediaMTX version and effective track-gather timeout before comparing it with
CI. In a disposable or staging instance, compare the default setting with 12s
on the same code and check both directions, first remote frame, and teardown.
The public [validation workflow](../../.github/PUBLIC_VALIDATION.md) offers a
separate `mediamtx-default` diagnostic using the same test assertions.
