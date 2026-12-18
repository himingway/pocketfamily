"""Reject backwards stable promotion, including after a partial previous release."""
import re
import sys

STABLE = re.compile(r"v?(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)")


def check_order(candidate, existing):
    next_version = STABLE.fullmatch(candidate)
    if not next_version:  # prereleases never acquire moving stable aliases
        return
    key = tuple(map(int, next_version.groups()))
    for ref in existing:
        version = STABLE.fullmatch(ref.strip())
        if version and tuple(map(int, version.groups())) > key:
            raise ValueError(f"Refusing to promote {candidate}: newer stable {version[0]} exists")


if __name__ == "__main__":
    try:
        check_order(sys.argv[1], sys.stdin)
    except ValueError as error:
        sys.exit(str(error))
