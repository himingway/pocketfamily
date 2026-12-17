#!/usr/bin/env bash
set -euo pipefail
umask 077
export LC_ALL=C
die() { printf '::error::%s\n' "$1" >&2; exit 1; }

[[ "${GITHUB_SHA:-}" =~ ^[0-9a-f]{40}$ ]] || die 'A full Actions commit SHA is required.'
[[ "$(git rev-parse HEAD)" == "$GITHUB_SHA" ]] || die 'Checkout differs from the selected commit.'
work=$(mktemp -d "$RUNNER_TEMP/pf-acr.XXXXXXXX")
log="$work/build.log"
output="$work/image.tar"
builder="pf-ci-$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT"
container=
retain=false
cleanup() {
  if [[ -n "$container" ]]; then docker rm -f "$container" >/dev/null 2>&1 || true; fi
  docker buildx rm "$builder" >/dev/null 2>&1 || true
  if [[ "$retain" != true ]]; then rm -f "$output"; fi
  rm -rf "$work/context" "$log" "$work/index.json"
  if [[ "$retain" != true ]]; then rmdir "$work" 2>/dev/null || true; fi
}
trap cleanup EXIT

# Self-contained build context from the selected public commit. No local
# environment files, credentials, .git, or deployment files can enter it.
mkdir "$work/context"
if ! git archive "$GITHUB_SHA" -- Dockerfile Dockerfile.dockerignore package.json \
  pnpm-workspace.yaml pnpm-lock.yaml tsconfig.base.json \
  apps/server apps/web packages/shared packages/rtc-core prototype/package.json |
  tar -xf - -C "$work/context"; then
  die 'Could not prepare the commit-bound build context.'
fi

# The disposable standard hosted runner installs only the arm64 emulator for
# the smoke test; no runner or registry credentials are used by this script.
if ! docker run --privileged --rm \
  docker.io/tonistiigi/binfmt@sha256:400a4873b838d1b89194d982c45e5fb3cda4593fbfd7e08a02e76b03b21166f0 \
  --install arm64 >"$log" 2>&1; then
  die 'Could not enable arm64 smoke-test emulation.'
fi
if ! docker buildx create --name "$builder" --driver docker-container \
  --driver-opt image=docker.io/moby/buildkit@sha256:806a47f64ca083ba5729962932a9a5221cce2caf09948e20e671161835091f0c \
  >"$log" 2>&1; then
  die 'Could not initialize the pinned build tool.'
fi

epoch=$(git show -s --format=%ct "$GITHUB_SHA")
[[ "$epoch" =~ ^[0-9]+$ ]] || die 'Could not derive the build timestamp.'
if ! docker buildx build --builder "$builder" --platform linux/amd64,linux/arm64 \
  --provenance=false --sbom=false \
  --build-arg "SOURCE_DATE_EPOCH=$epoch" \
  --label "org.opencontainers.image.revision=$GITHUB_SHA" \
  --output "type=oci,dest=$output,rewrite-timestamp=true" "$work/context" >"$log" 2>&1; then
  die 'The two-platform production build failed. Raw diagnostics were not published.'
fi
meta=$(python3 -B .github/scripts/inspect-acr-oci.py "$output" "$GITHUB_SHA") ||
  die 'The candidate image layout or source binding is invalid.'
digest=$(jq -er '.index' <<<"$meta")
# Ensure the transport used by the publish job sees the exact root manifest.
if ! skopeo inspect --raw "oci-archive:$output" >"$work/index.json" 2>"$log"; then
  die 'Could not read the candidate image index.'
fi
[[ "sha256:$(sha256sum "$work/index.json" | cut -d ' ' -f 1)" == "$digest" ]] ||
  die 'The candidate archive has an unexpected transport digest.'

for arch in amd64 arm64; do
  tag="pocketfamily-candidate:ci-$arch"
  smoke_port=13000
  if ! skopeo --override-os linux --override-arch "$arch" copy --format v2s2 \
    "oci-archive:$output" "docker-daemon:$tag" >"$log" 2>&1; then
    die "Could not load the $arch candidate for a private smoke test."
  fi
  expected=$(jq -er --arg arch "$arch" '.configs[$arch]' <<<"$meta")
  [[ "$(docker image inspect --format '{{.Id}} {{.Architecture}}' "$tag" 2>"$log")" \
      == "$expected $arch" ]] || die "The $arch test image differs from the archive."
  if ! container=$(docker run --detach --platform "linux/$arch" --network none --read-only \
    --tmpfs /app/data:rw,uid=1000,gid=1000,mode=0700 \
    --tmpfs /tmp:rw,mode=1777 --cap-drop ALL --security-opt no-new-privileges=true \
    --health-interval 2s --health-start-period 5s \
    -e "PORT=$smoke_port" \
    -e HOST=127.0.0.1 -e MEDIAMTX_WEBRTC_URL=http://127.0.0.1:18889 \
    -e JWT_SECRET=synthetic-ci-smoketest-jwt-not-a-live-secret \
    -e ADMIN_SECRET=synthetic-ci-smoketest-admin "$tag" 2>"$log"); then
    die "The $arch image could not start."
  fi
  passed=false
  for attempt in {1..45}; do
    # Override only probe scheduling, not its command: the image-provided
    # healthcheck must itself succeed with the nondefault internal PORT.
    if [[ "$(docker inspect --format '{{.State.Health.Status}}' "$container" 2>"$log")" == healthy ]] &&
      docker exec "$container" node -e '
      const assert = require("node:assert/strict");
      async function smoke() {
        assert.equal(process.getuid(), 1000);
        assert.equal(process.env.PORT, process.argv[1]);
        const base = "http://127.0.0.1:" + process.argv[1];
        const get = p => fetch(base + p, {signal: AbortSignal.timeout(3_000)});
        const health = await get("/api/health");
        assert.ok(health.ok && (await health.json()).status === "ok");
        const pwa = await get("/");
        assert.ok(pwa.ok && (await pwa.text()).includes("id=\"app\""));
        const manifest = await get("/manifest.webmanifest");
        assert.ok(manifest.ok && typeof (await manifest.json()).name === "string");
      }
      smoke().catch(() => process.exitCode = 1);
    ' "$smoke_port" >"$log" 2>&1; then
      passed=true
      break
    fi
    if [[ "$(docker inspect --format '{{.State.Running}}' "$container" 2>"$log")" != true ]]; then break; fi
    sleep 1
  done
  [[ "$passed" == true ]] || die "The $arch Docker healthcheck, API or PWA did not pass on the nondefault port."
  docker rm -f "$container" >"$log" 2>&1
  container=
  printf 'Synthetic production image smoke test passed: linux/%s.\n' "$arch"
done

checksum=$(sha256sum "$output" | cut -d ' ' -f 1)
printf 'archive=%s\nchecksum=%s\ndigest=%s\n' "$output" "$checksum" "$digest" >>"$GITHUB_OUTPUT"
if [[ "${RETAIN_CANDIDATE:-false}" == true ]]; then retain=true; fi
