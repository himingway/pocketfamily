"""Route CI jobs based on the full, NUL-delimited Git diff."""
import json
import os
import re
import subprocess
import sys


FULL_ANDROID = ("baseline", "handoff", "hevc", "camera", "camera-direct", "voice-startup", "watch-only")
FOCUSED_ANDROID = ("baseline", "watch-only")
ANDROID_PRESENTATION = frozenset({
    b"apps/android-native/app/src/main/kotlin/com/pocketfamily/nativeapp/VoiceCallUi.kt",
    b"apps/android-native/app/src/main/res/values/strings.xml",
    b"apps/android-native/app/src/main/res/values/colors.xml",
    b"apps/android-native/app/src/main/res/values/dimens.xml",
})


def classify(paths):
    web = docker = False
    android = "none"
    other_code = False
    for p in paths:
        if p.startswith((b"docs/", b"deploy/")) or p in {
            b"README.md", b"CHANGELOG.md", b"LICENSE", b"LICENSE.md", b".gitignore",
        }:
            continue
        if ((p.startswith(b".github/") and p.lower().endswith(b".md"))
                or (p.startswith(b"apps/android-native/") and p.lower().endswith((b".md", b".rst")))):
            continue
        if p in ANDROID_PRESENTATION:
            if android == "none":
                android = "focused"
            continue
        other_code = True
        if p.startswith(b"apps/android-native/"):
            android = "full"
        elif p.startswith((b"apps/server/", b"packages/shared/")):
            web = docker = True
            android = "full"
        elif p.startswith((b"apps/web/", b"packages/rtc-core/")):
            web = docker = True
        elif p == b"prototype/package.json":
            web = docker = True
            android = "full"
        elif p.startswith((b"prototype/", b"tests/")) or p == b"playwright.config.ts":
            web = True
        elif p in {
            b"Dockerfile", b"Dockerfile.dockerignore", b".dockerignore",
            b".github/scripts/docker-build-smoke.sh", b".github/scripts/inspect-oci.py",
            b".github/scripts/ghcr-push.sh",
        }:
            web = docker = True
        elif p in {
            b".github/workflows/ci.yml", b".github/scripts/prepare-ffmpeg.sh",
            b".github/scripts/verify-apk.sh", b".github/scripts/route-ci.py",
            b".github/scripts/test-ci-scripts.py",
        } or p.startswith(b".github/actions/setup-android-ci/"):
            web = docker = True
            android = "full"
        else:
            # Lockfiles, release scripts, and unclassified changes run all affected suites.
            web = docker = True
            android = "full"
    if android == "focused" and other_code:
        android = "full"
    return web, android, docker


def git(*args):
    return subprocess.check_output(("git", *args), stderr=subprocess.DEVNULL)


def main():
    try:
        event = os.environ["GITHUB_EVENT_NAME"]
        if event == "workflow_dispatch":
            result = True, "full", True
        else:
            head = os.environ["GITHUB_SHA"]
            if not re.fullmatch(r"[0-9a-f]{40}", head) or git("rev-parse", "HEAD").strip() != head.encode():
                raise ValueError("Unexpected checkout HEAD")
            if event == "pull_request":
                parents = git("rev-list", "--parents", "-1", "HEAD").split()
                if len(parents) != 3 or parents[0] != head.encode():
                    raise ValueError("Expected a PR merge commit checkout")
                before = parents[1].decode("ascii")
            elif event == "push":
                before = os.environ.get("CI_PREVIOUS_SHA", "")
            else:
                raise ValueError(f"Unsupported CI event: {event}")

            if event == "push" and (not re.fullmatch(r"[0-9a-f]{40}", before) or set(before) == {"0"}):
                result = True, "full", True
            else:
                if not re.fullmatch(r"[0-9a-f]{40}", before):
                    raise ValueError("Unexpected comparison base SHA")
                try:
                    changed = git("diff", "--no-ext-diff", "--no-renames", "--name-only", "-z", before, head, "--")
                except subprocess.CalledProcessError:
                    if event != "push":
                        raise
                    result = True, "full", True
                else:
                    result = classify(p for p in changed.split(b"\0") if p)

        web, mode, docker = result
        profiles = {"none": ("baseline",), "focused": FOCUSED_ANDROID, "full": FULL_ANDROID}[mode]
        with open(os.environ["GITHUB_OUTPUT"], "a", encoding="utf-8") as out:
            out.write(f"web={str(web).lower()}\nandroid={mode}\ndocker={str(docker).lower()}\n")
            out.write(f"android_profiles={json.dumps(profiles, separators=(',', ':'))}\n")

        print(f"web: {'selected' if web else 'not affected'}")
        print(f"docker: {'selected' if docker else 'not affected'}")
        if mode == "none":
            print("android: not affected")
        else:
            print(f"android: {mode} ({', '.join(profiles)})")
        return 0
    except (ValueError, OSError, subprocess.CalledProcessError, KeyError) as exc:
        print(f"::error::CI path planning failed: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
