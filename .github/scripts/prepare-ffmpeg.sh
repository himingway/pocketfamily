#!/usr/bin/env bash
set -euo pipefail
export LC_ALL=C

has_required_codecs() {
  local encoders codec
  command -v ffmpeg >/dev/null || return 1
  encoders=$(ffmpeg -hide_banner -encoders 2>/dev/null) || return 1
  for codec in libx264 libx265 libopus; do
    grep -Eq "[[:blank:]]$codec[[:blank:]]" <<<"$encoders" || return 1
  done
}

if has_required_codecs; then
  echo "FFmpeg: hosted binary provides all required codecs (libx264, libx265, libopus)."
  exit 0
fi

echo "FFmpeg: installing distro package with required encoders..."
timeout --kill-after=10s 180s sudo apt-get update -o Acquire::Retries=2 \
  -o Acquire::http::Timeout=30 -o Acquire::https::Timeout=30
timeout --kill-after=10s 240s sudo apt-get install --no-install-recommends -y \
  -o Acquire::Retries=2 -o Acquire::http::Timeout=30 -o Acquire::https::Timeout=30 ffmpeg

has_required_codecs
echo "FFmpeg: apt package provides all required codecs (libx264, libx265, libopus)."
