# PocketFamily Android

The Kotlin app uses native Android UI and libwebrtc for media. It requires Android 9 or newer (API 28); the project compiles against SDK 36. The Gradle wrapper and pinned dependencies are in this directory.

Run the JVM tests and build an unsigned-for-release debug target with JDK 17 and Android SDK 36:

```sh
./gradlew :nativecall:test :app:assembleDebug
```

The CI workflow uses isolated localhost services and an Android API 35 emulator to cover baseline voice, network handoff, HEVC, Camera2, browser camera playback, delayed voice startup and watch-only playback. It is not a physical-device acceptance run or a production deployment. The `fixture` variant, test certificate and synthetic credentials are for tests only.

## Watch Pocket 4

On the paired home screen, tap **观看 Pocket 4**, then **全屏**. Fullscreen follows system rotation (turn off Android rotation lock for landscape). The video preserves its aspect ratio; some streams leave black bars. Tap **退出全屏** or use Android Back to return without restarting the viewer or an ongoing voice call. Watching keeps the visible screen awake without requesting microphone or camera access. Pressing Home stops the foreground preview; tap **观看 Pocket 4** again to resume after returning.

The isolated watch-only case checks moving pixels, the same MediaMTX reader across fullscreen/back and rotation, no capture permissions, and viewer cleanup when leaving. The baseline voice case also checks consecutive RTP while toggling fullscreen.
