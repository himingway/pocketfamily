#!/usr/bin/env python3
"""Publish only reviewed Chrome fixture case names and bounded status categories."""
import json
import sys

CASES = (
    "family-lifecycle",
    "phone-camera-warmup",
    "bilateral-cameras",
    "reject-cancel-revoke",
    "pocket-drop-preemption",
    "ios-background",
    "offline-end-reload",
    "one-way-voice-retry",
    "replacement-capture-cleanup",
    "push-repair-binding",
    "track-stop-mute",
    "bench-whip-whep",
    "bench-handover",
    "bench-auth-source-errors",
)
STATUSES = ("passed", "failed", "timed-out", "interrupted", "skipped", "not-run")
SUITE = ("passed", "failed", "timed-out", "interrupted")


def main():
    try:
        with open(sys.argv[1], "rb") as handle:
            data = json.loads(handle.read(4096))
        if (
            not isinstance(data, dict)
            or data.keys() != {"schema", "unexpected", "suite", "cases"}
            or type(data["schema"]) is not int
            or data["schema"] != 1
            or data["unexpected"] is not False
            or data["suite"] not in SUITE
            or not isinstance(data["cases"], dict)
            or data["cases"].keys() != set(CASES)
            or any(value not in STATUSES for value in data["cases"].values())
        ):
            raise ValueError()
    except (OSError, ValueError, IndexError, RecursionError):
        print("Chromium fixture statuses: unavailable or unrecognized.")
        return 1

    print("Chromium fixture suite:", data["suite"] + ".")
    for case in CASES:
        print("Chromium fixture " + case + ": " + data["cases"][case] + ".")
    return int(data["suite"] != "passed" or any(data["cases"][case] != "passed" for case in CASES))


if __name__ == "__main__":
    sys.exit(main())
