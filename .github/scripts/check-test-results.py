"""Only emit fixed labels and status for explicitly required test methods."""
import sys
from pathlib import Path
from xml.etree import ElementTree as ET

ROOT = Path("apps/android-native")
MODE = sys.argv[1]


def assess(root, expected):
    tests = {}
    try:
        for path in root.rglob("TEST-*.xml"):
            for test in ET.parse(path).iter("testcase"):
                name = test.attrib.get("name")
                if name in expected:
                    tests.setdefault(name, []).append(test)
    except (ET.ParseError, OSError):
        print("Test-result report could not be read.")
        return False
    all_ok = True
    for name in expected:
        cases = tests.get(name, [])
        if len(cases) != 1:
            status = "missing" if not cases else "duplicate"
        else:
            status = (
                "not passed" if any(
                    cases[0].find(kind) is not None
                    for kind in ("failure", "error", "skipped")
                ) else "passed"
            )
        print(f"{name}: {status}.")
        all_ok &= status == "passed"
    return all_ok


if MODE == "jvm":
    passed = assess(ROOT / "nativecall/build/test-results/test", (
        "missingPublisherGetsBoundedTimeButOtherFailuresDoNot",
        "stablePlaybackRestoresBudgetButSingleOrBriefFramesDoNot",
        "restoresOnceAcrossServiceRecreationAndClearsOnConfirmation",
        "invalidOrUnrelatedFirstSnapshotNeverEndsAnotherCall",
        "staleAcknowledgementAndCorruptOrUnavailableStorageAreSafe",
    ))
else:
    screen = ("activeNativeCallKeepsSendingRtpWithScreenOffAndStopsOnRemoteHangup",)
    app = {
        "baseline": screen + ("receiveExhaustionLeavesTheOriginalMicrophoneControllable",
                              "directionalFailuresAreDistinctFromConnectedOrEnded"),
        "hevc": screen + ("receiveExhaustionLeavesTheOriginalMicrophoneControllable",
                          "directionalFailuresAreDistinctFromConnectedOrEnded"),
        "camera": screen,
        "camera-direct": screen,
        "voice-startup": screen + ("voiceCallLifecycleRecoversACommandAndControlPlaneInterruption",),
        "handoff": ("nativeCallSurvivesEmulatorWifiToCellularAndBack",),
        "watch-only": ("pairedHomeCanWatchLatePocketAndReopenWithoutCapturePermissions",),
    }
    if MODE not in app:
        raise SystemExit("Unexpected emulator profile.")
    passed = assess(ROOT / "app/build/outputs/androidTest-results", app[MODE])
    if MODE in ("baseline", "hevc"):
        rtc = assess(ROOT / "rtcandroid/build/outputs/androidTest-results", (
            "twoPairedNativeRolesExchangeRtpViaRealMediaMtxAndHangup",
            "decodesChangingPocketVideoAndDeletesOnlyItsWhepSession",
            "pendingEndRequiresSameIdAndOneAttemptPerAuthenticatedSocket",
        ))
        passed = passed and rtc

raise SystemExit(0 if passed else 1)
