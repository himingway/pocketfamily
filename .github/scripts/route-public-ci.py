"""Plan public CI from Git's full, NUL-delimited tracked-path list."""
import os
import re
import subprocess
import sys


def classify(paths):
    web = android = docker = False
    for p in paths:
        if p.startswith(b"docs/") or p in {
            b"README.md", b"CHANGELOG.md", b"LICENSE", b"LICENSE.md",
            b".gitignore", b".github/PUBLIC_VALIDATION.md", b".github/ACR_RELEASE.md",
        }:
            continue
        if p.startswith(b"apps/android-native/"):
            if not p.lower().endswith((b".md", b".rst")):
                android = True
        elif p.startswith((b"apps/server/", b"packages/shared/")):
            web = android = docker = True
        elif p.startswith((b"apps/web/", b"packages/rtc-core/")):
            web = docker = True
        elif p == b"prototype/package.json":
            web = android = docker = True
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
            b".github/scripts/check-test-results.py",
        }:
            web = android = True
        elif p.startswith(b".github/") and p.lower().endswith(b".md"):
            continue
        else:
            # Lockfiles, the planner itself and unclassified changes run all
            # possibly affected checks rather than assuming a new path is safe.
            web = android = docker = True
    return web, android, docker


def git(*args):
    return subprocess.check_output(
        ("git", *args), stderr=subprocess.DEVNULL,
    )


def main():
    try:
        event = os.environ["GITHUB_EVENT_NAME"]
        if event == "workflow_dispatch":
            result = True, True, False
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
                result = True, True, True
            else:
                result = classify(p for p in changed.split(b"\0") if p)
        with open(os.environ["GITHUB_OUTPUT"], "a", encoding="utf-8") as out:
            for name, selected in zip(("web", "android", "docker"), result, strict=True):
                out.write(f"{name}={str(selected).lower()}\n")
                if event == "push" and name != "docker":
                    continue
                print(f"{name}: {'selected' if selected else 'not affected'}.")
        return 0
    except (ValueError, OSError, subprocess.CalledProcessError, KeyError):
        print("::error::CI path planning did not complete; no affected check was certified.", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
