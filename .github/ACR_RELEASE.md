# Build and publish PocketFamily to private ACR

This workflow only publishes a container image. It does not deploy or restart
PocketFamily, create a GitHub Release, update `latest`, or publish to GHCR.
The public GitHub workflow never uploads an image artifact or Docker build
record. It has no automatic push, PR, or tag trigger. The separate
[public Docker smoke workflow](PUBLIC_VALIDATION.md) builds affected `main`
commits automatically without credentials, retaining artifacts, or publishing.

## Configure the boundary before enabling publication

1. In this repository's **Settings → Environments**, create `acr-release`. Add
   at least one **required reviewer** you trust and set **Deployment branches
   and tags → Selected branches and tags** to exactly one **branch** named
   `main` (no tag or wildcard rules). Disable admin bypass if available. Enable
   **Prevent self-review** when a separate reviewer is available; a solo owner
   can leave it off and explicitly approve the job after dispatch.
2. In **that environment's secrets**, set these four existing names:
   - `ACR_REGISTRY`: bare Alibaba Cloud ACR hostname ending in
     `.aliyuncs.com`, reachable from GitHub-hosted runners. No `https://`,
     port, namespace or path.
   - `ACR_NAMESPACE`: destination namespace, not an image path.
   - `ACR_USERNAME` and `ACR_PASSWORD`: a scoped ACR credential permitted to
     pull and push only the target repository. Do not add them to files, chat,
     inputs, job summaries, run logs or variables.
3. Remove all four same-named **repository-level** Secrets and any organization
   Secrets by those names exposed to this repository. GitHub otherwise lets
   these values fall back into a job that references an environment. A
   credential-free precheck refuses to publish if it detects any such fallback.
   Limit who can edit workflows and write to `main`; enable branch protection
   where available. Create the private `pocketfamily` repository in ACR before
   the first push and enable immutable tags in ACR if the edition supports it.

## Validate and publish

In **Actions → Build or publish PocketFamily to private ACR → Run workflow**,
select **main**. The default **publish = false** builds the two-platform OCI
image and smoke tests the same image (including the real packaged API and PWA)
for Linux amd64 and arm64. Both receive a nondefault internal `PORT` and
must become healthy using the packaged Docker healthcheck. The dry run does
not evaluate ACR secrets or reach ACR and does not retain the image on GitHub.

Only after reviewing the dry run and the settings above, run it again with
**publish = true** and deliberately approve the protected job. It rebuilds the
exact selected commit and repeats the same tests. The credential-scope and
protected-environment precheck must pass before the unprivileged candidate
build starts. The protected job then rebuilds and verifies the same commit;
only its final authenticated step sees the four environment secrets. It
pushes the tested image under
`sha-<full-commit-sha>`, refuses to overwrite an existing different digest,
and checks both the remote tag and direct digest resolve to that exact image.
The log and summary expose the tag and digest, not the destination identity.
If the tag already contains the same verified image, there is no redundant push.

Pull by digest where possible. Configure runtime environment variables and
persistent `/app/data` on the deployment host through its existing private
configuration; publication does not change that host. This smoke test needs no
camera, NAS, MediaMTX system or live credentials, and is not media QA.
