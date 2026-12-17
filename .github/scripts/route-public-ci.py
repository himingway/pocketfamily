"""Plan public CI from Git's full, NUL-delimited tracked-path list."""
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
        if p.startswith(b"docs/") or p in {
            b"README.md", b"CHANGELOG.md", b"LICENSE", b"LICENSE.md",
            b".gitignore", b".github/PUBLIC_VALIDATION.md", b".github/ACR_RELEASE.md",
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
            b".github/workflows/build-main-docker.yml", b".github/scripts/acr-build.sh",
            b".github/scripts/inspect-acr-oci.py",
        }:
            # PRs sanity-check related code without executing privileged Docker.
            # The actual Dockerfile is exercised after the change reaches main.
            web = docker = True
        elif p in {
            b".github/workflows/public-ci.yml", b".github/scripts/public-ci.sh",
            b".github/scripts/check-test-results.py", b".github/scripts/prepare-ffmpeg.sh",
            b".github/scripts/test-public-ci.sh",
        } or p.startswith(b".github/actions/setup-android-ci/"):
            web = True
            android = "full"
        else:
            # Lockfiles, the planner itself and unclassified changes run all
            # possibly affected checks rather than assuming a new path is safe.
            web = docker = True
            android = "full"
    if android == "focused" and other_code:
        android = "full"
    return web, android, docker


def git(*args):
    return subprocess.check_output(
        ("git", *args), stderr=subprocess.DEVNULL,
    )


def main():
    try:
        event = os.environ["GITHUB_EVENT_NAME"]
        if event == "workflow_dispatch":
            result = True, "full", False
        else:
            head = os.environ["GITHUB_SHA"]
            if not re.fullmatch(r"[0-9a-f]{40}", head) or git("rev-parse", "HEAD").strip() != head.encode():
                raise ValueError("Unexpected checkout")
            if event == "pull_request":
                parents = git("rev-list", "--parents", "-1", "HEAD").split()
                if len(parents) != 3 or parents[0] != head.encode():
                    raise ValueError("Expected a synthetic PR merge checkout")
                before = parents[1].decode("ascii")
            elif event == "push":
                before = os.environ["CI_PREVIOUS_SHA"]
            else:
                raise ValueError("Unexpected CI event")
            if not re.fullmatch(r"[0-9a-f]{40}", before):
                raise ValueError("Unexpected comparison base")
            try:
                changed = git("diff", "--no-ext-diff", "--no-renames", "--name-only", "-z", before, head, "--")
            except subprocess.CalledProcessError:
                if event != "push":
                    raise
                # A recreated/force-updated main can make the old SHA unavailable.
                # Build rather than incorrectly treating an unknown diff as docs-only.
                result = True, "full", True
            else:
                result = classify(p for p in changed.split(b"\0") if p)
        web, mode, docker = result
        # Use a non-empty sentinel for the unselected job. The job is skipped;
        # an empty or malformed matrix must never masquerade as a pass.
        profiles = {"none": ("baseline",), "focused": FOCUSED_ANDROID, "full": FULL_ANDROID}[mode]
        with open(os.environ["GITHUB_OUTPUT"], "a", encoding="utf-8") as out:
            out.write(f"web={str(web).lower()}\nandroid={mode}\ndocker={str(docker).lower()}\n")
            out.write(f"android_profiles={json.dumps(profiles, separators=(',', ':'))}\n")
        if event == "push":
            print(f"docker: {'selected' if docker else 'not affected'}.")
        else:
            print(f"web: {'selected' if web else 'not affected'}.")
            if mode == "none":
                print("android: not affected.")
            else:
                print(f"android: {mode} ({', '.join(profiles)}).")
        return 0
    except (ValueError, OSError, subprocess.CalledProcessError, KeyError):
        print("::error::CI path planning did not complete; no affected check was certified.", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
