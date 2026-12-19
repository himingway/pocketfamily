#!/usr/bin/env bash
set -euo pipefail
umask 077
export LC_ALL=C

work=
log=
output=
builder="pf-build-${GITHUB_RUN_ID:-local}-${GITHUB_RUN_ATTEMPT:-0}"
container=
retain=false

die() {
  echo "::error::$1" >&2
  if [[ -n "$log" && -s "$log" ]]; then
    echo "--- Recent build/smoke log ---" >&2
    tail -n 80 "$log" >&2 || true
  fi
  exit 1
}

[[ "${GITHUB_SHA:-}" =~ ^[0-9a-f]{40}$ ]] || die 'A full 40-char GITHUB_SHA is required.'
[[ "$(git rev-parse HEAD)" == "$GITHUB_SHA" ]] || die 'Checkout HEAD differs from GITHUB_SHA.'

work=$(mktemp -d "${RUNNER_TEMP:-/tmp}/pf-docker.XXXXXXXX")
log="$work/build.log"
output="$work/image.tar"

cleanup() {
  if [[ -n "$container" ]]; then docker rm -f "$container" >/dev/null 2>&1 || true; fi
  docker buildx rm "$builder" >/dev/null 2>&1 || true
  if [[ "$retain" != true ]]; then rm -f "$output"; fi
  rm -rf "$work/context" "$log" "$work/index.json"
  if [[ "$retain" != true ]]; then rmdir "$work" 2>/dev/null || true; fi
}
trap cleanup EXIT

# Prepare a clean commit-bound build context so untracked files can never enter the image.
mkdir "$work/context"
if ! git archive "$GITHUB_SHA" -- Dockerfile Dockerfile.dockerignore package.json \
  pnpm-workspace.yaml pnpm-lock.yaml tsconfig.base.json \
  apps/server apps/web packages/shared packages/rtc-core prototype/package.json |
  tar -xf - -C "$work/context"; then
  die 'Could not prepare commit-bound Docker build context.'
fi

if ! docker run --privileged --rm \
  docker.io/tonistiigi/binfmt@sha256:400a4873b838d1b89194d982c45e5fb3cda4593fbfd7e08a02e76b03b21166f0 \
  --install arm64 >"$log" 2>&1; then
  die 'Could not enable arm64 emulation via binfmt.'
fi

if ! docker buildx create --name "$builder" --driver docker-container \
  --driver-opt image=docker.io/moby/buildkit@sha256:806a47f64ca083ba5729962932a9a5221cce2caf09948e20e671161835091f0c \
  >"$log" 2>&1; then
  die 'Could not initialize BuildKit builder.'
fi

epoch=$(git show -s --format=%ct "$GITHUB_SHA")
created=$(git show -s --format=%cI "$GITHUB_SHA")
[[ "$epoch" =~ ^[0-9]+$ ]] || die 'Could not derive commit timestamp.'

label_args=(
  --label "org.opencontainers.image.revision=$GITHUB_SHA"
  --label "org.opencontainers.image.created=$created"
)
if [[ -n "${IMAGE_VERSION:-}" ]]; then
  label_args+=(--label "org.opencontainers.image.version=$IMAGE_VERSION")
fi
if [[ -n "${IMAGE_SOURCE:-}" ]]; then
  label_args+=(--label "org.opencontainers.image.source=$IMAGE_SOURCE")
fi

echo "Building multi-arch OCI image (linux/amd64, linux/arm64) for commit $GITHUB_SHA..."
if ! docker buildx build --builder "$builder" --platform linux/amd64,linux/arm64 \
  --provenance=false --sbom=false \
  --build-arg "SOURCE_DATE_EPOCH=$epoch" \
  "${label_args[@]}" \
  --output "type=oci,dest=$output,rewrite-timestamp=true" "$work/context" >"$log" 2>&1; then
  die 'Multi-arch Docker build failed.'
fi

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
meta=$(python3 -B "$SCRIPT_DIR/inspect-oci.py" "$output" "$GITHUB_SHA" "${IMAGE_VERSION:-}") ||
  die 'OCI archive layout or metadata verification failed.'
digest=$(jq -er '.index' <<<"$meta")

if ! skopeo inspect --raw "oci-archive:$output" >"$work/index.json" 2>"$log"; then
  die 'Could not inspect OCI archive index via skopeo.'
fi
[[ "sha256:$(sha256sum "$work/index.json" | cut -d ' ' -f 1)" == "$digest" ]] ||
  die 'OCI archive transport digest mismatch.'

for arch in amd64 arm64; do
  tag="pocketfamily-smoke:ci-$arch"
  smoke_port=13000
  if ! skopeo --override-os linux --override-arch "$arch" copy --format v2s2 \
    "oci-archive:$output" "docker-daemon:$tag" >"$log" 2>&1; then
    die "Could not load linux/$arch image for smoke test."
  fi
  expected=$(jq -er --arg arch "$arch" '.configs[$arch]' <<<"$meta")
  [[ "$(docker image inspect --format '{{.Id}} {{.Architecture}}' "$tag" 2>"$log")" \
      == "$expected $arch" ]] || die "Loaded linux/$arch image ID differs from OCI archive."

  if ! container=$(docker run --detach --platform "linux/$arch" --network none --read-only \
    --tmpfs /app/data:rw,uid=1000,gid=1000,mode=0700 \
    --tmpfs /tmp:rw,mode=1777 --cap-drop ALL --security-opt no-new-privileges=true \
    --health-interval 2s --health-start-period 5s \
    -e "PORT=$smoke_port" \
    -e HOST=127.0.0.1 -e MEDIAMTX_WEBRTC_URL=http://127.0.0.1:18889 \
    -e JWT_SECRET=smoke-test-jwt-secret-not-for-production \
    -e ADMIN_SECRET=smoke-test-admin-secret "$tag" 2>"$log"); then
    die "Could not start linux/$arch container."
  fi

  passed=false
  for _ in {1..45}; do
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
      smoke().catch(err => { console.error(err); process.exitCode = 1; });
    ' "$smoke_port" >"$log" 2>&1; then
      passed=true
      break
    fi
    if [[ "$(docker inspect --format '{{.State.Running}}' "$container" 2>"$log")" != true ]]; then
      docker logs "$container" >"$log" 2>&1 || true
      break
    fi
    sleep 1
  done

  [[ "$passed" == true ]] || die "Smoke test failed on linux/$arch (healthcheck, /api/health, or PWA check)."
  docker rm -f "$container" >/dev/null 2>&1
  container=
  echo "Smoke test passed: linux/$arch"
done

checksum=$(sha256sum "$output" | cut -d ' ' -f 1)
if [[ -n "${GITHUB_OUTPUT:-}" ]]; then
  printf 'archive=%s\nchecksum=%s\ndigest=%s\n' "$output" "$checksum" "$digest" >>"$GITHUB_OUTPUT"
fi
echo "Verified multi-arch OCI index digest: $digest"
if [[ "${RETAIN_CANDIDATE:-false}" == true ]]; then
  retain=true
fi
