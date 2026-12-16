"""Verify the release environment using public GitHub policy metadata, never secrets."""
import json
import os
import sys
import urllib.request


def valid(env, branches):
    if not isinstance(env, dict) or not isinstance(branches, dict):
        return False
    rules = env.get("protection_rules")
    policy = env.get("deployment_branch_policy")
    selected = branches.get("branch_policies")
    return (
        env.get("name") == "acr-release"
        and isinstance(policy, dict)
        and policy.get("protected_branches") is False
        and policy.get("custom_branch_policies") is True
        and isinstance(rules, list)
        and any(isinstance(r, dict) and r.get("type") == "required_reviewers"
                and isinstance(r.get("reviewers"), list) and r["reviewers"] for r in rules)
        and branches.get("total_count") == 1
        and isinstance(selected, list)
        and len(selected) == 1
        and isinstance(selected[0], dict)
        and selected[0].get("name") == "main"
        # Legacy GET responses omit the type. A tag-only policy cannot admit
        # this workflow: GitHub itself still enforces the refs/heads/main gate.
        and selected[0].get("type", "branch") == "branch"
    )


def fetch(url):
    req = urllib.request.Request(url, headers={
        "Accept": "application/vnd.github+json", "X-GitHub-Api-Version": "2026-03-10",
        "User-Agent": "PocketFamily-release-policy-check",
    })
    with urllib.request.urlopen(req, timeout=12) as response:
        if response.geturl() != url:
            raise ValueError("Unexpected API response URL")
        return json.loads(response.read(512_000))


def main():
    try:
        if os.environ.get("GITHUB_REPOSITORY_ID") != "1498934142":
            raise ValueError("Unexpected repository ID")
        url = "https://api.github.com/repos/himingway/pocketfamily/environments/acr-release"
        if not valid(fetch(url), fetch(url + "/deployment-branch-policies?per_page=100")):
            raise ValueError("Incomplete policy")
    except (ValueError, OSError, TypeError):
        print("::error::Cannot verify the main-only acr-release environment and required reviewer.", file=sys.stderr)
        return 1
    print("The release environment has a required reviewer and a main-only policy.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
