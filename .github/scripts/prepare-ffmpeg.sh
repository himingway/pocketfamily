#!/usr/bin/env bash
set -euo pipefail
export LC_ALL=C
progress() { printf '%s\n' "$1" >"${PF_CI_PROGRESS_FILE:?}"; }

has_required_codecs() {
  local encoders codec
  command -v ffmpeg >/dev/null || return 1
  encoders=$(ffmpeg -hide_banner -encoders 2>/dev/null) || return 1
  for codec in libx264 libx265 libopus; do
    grep -Eq "[[:blank:]]$codec[[:blank:]]" <<<"$encoders" || return 1
  done
}

progress ffmpeg-host-check
if has_required_codecs; then
  progress ffmpeg-host-ready
  exit 0
fi

# Use the standard distro packages when the runner image has no usable binary.
# Bound slow mirror waits; never proceed without the exact required encoders.
progress ffmpeg-apt-update
timeout --kill-after=10s 180s sudo apt-get update -o Acquire::Retries=2 \
  -o Acquire::http::Timeout=30 -o Acquire::https::Timeout=30
progress ffmpeg-apt-install
timeout --kill-after=10s 240s sudo apt-get install --no-install-recommends -y \
  -o Acquire::Retries=2 -o Acquire::http::Timeout=30 -o Acquire::https::Timeout=30 ffmpeg
progress ffmpeg-fallback-check
has_required_codecs
progress ffmpeg-fallback-ready
