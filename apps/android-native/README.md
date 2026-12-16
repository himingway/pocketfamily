# PocketFamily Android

The Kotlin app uses native Android UI and libwebrtc for media. It requires Android 9 or newer (API 28); the project compiles against SDK 36. The Gradle wrapper and pinned dependencies are in this directory.

Run the JVM tests and build an unsigned-for-release debug target with JDK 17 and Android SDK 36:

```sh
./gradlew :nativecall:test :app:assembleDebug
```

The CI workflow uses isolated localhost services and an Android API 35 emulator to cover baseline voice, network handoff, HEVC, Camera2, browser camera playback, delayed voice startup and watch-only playback. It is not a physical-device acceptance run or a production deployment. The `fixture` variant, test certificate and synthetic credentials are for tests only.
