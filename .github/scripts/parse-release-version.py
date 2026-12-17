"""Parse and validate a SemVer release tag and derive Android/Docker metadata."""
import json
import os
import re
import sys


TAG_RE = re.compile(
    r"^v(?P<major>0|[1-9][0-9]*)\.(?P<minor>0|[1-9][0-9]*)\.(?P<patch>0|[1-9][0-9]*)"
    r"(?:-(?P<pre>[0-9A-Za-z]+(?:\.[0-9A-Za-z]+)*))?$"
)


def prerelease_offset(pre):
    if not pre:
        return 99
    parts = pre.lower().split(".")
    kind = parts[0]
    num = int(parts[1]) if len(parts) >= 2 and parts[1].isdigit() else 0
    if kind == "alpha":
        return 10 + min(num, 29)
    if kind == "beta":
        return 40 + min(num, 29)
    if kind == "rc":
        return 70 + min(num, 28)
    return 1


def parse_release_tag(tag, sha):
    if not re.fullmatch(r"[0-9a-f]{40}", sha):
        raise ValueError(f"Expected 40-char commit SHA, got: {sha!r}")
    match = TAG_RE.fullmatch(tag)
    if not match:
        raise ValueError(f"Release tag must match SemVer vMAJOR.MINOR.PATCH[-prerelease], got: {tag!r}")

    major = int(match.group("major"))
    minor = int(match.group("minor"))
    patch = int(match.group("patch"))
    pre = match.group("pre")

    if major > 2000 or minor >= 100 or patch >= 100:
        raise ValueError(f"Version components exceed supported Android versionCode bounds: {tag}")

    version = tag[1:]
    is_prerelease = pre is not None
    version_code = major * 1_000_000 + minor * 10_000 + patch * 100 + prerelease_offset(pre)
    short_sha = sha[:12]

    docker_tags = [tag, version, f"sha-{short_sha}"]
    if not is_prerelease:
        docker_tags.extend([f"{major}.{minor}", f"{major}", "latest"])

    return {
        "tag": tag,
        "version": version,
        "version_code": str(version_code),
        "is_prerelease": "true" if is_prerelease else "false",
        "docker_tags": " ".join(docker_tags),
    }


def main():
    if len(sys.argv) != 3:
        print("Usage: parse-release-version.py <tag> <full-sha>", file=sys.stderr)
        return 2
    try:
        info = parse_release_tag(sys.argv[1].strip(), sys.argv[2].strip())
    except ValueError as exc:
        print(f"::error::{exc}", file=sys.stderr)
        return 1

    output_path = os.environ.get("GITHUB_OUTPUT")
    if output_path:
        with open(output_path, "a", encoding="utf-8") as handle:
            for key, value in info.items():
                handle.write(f"{key}={value}\n")
    print(json.dumps(info, sort_keys=True))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
