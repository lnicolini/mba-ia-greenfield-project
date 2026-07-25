#!/usr/bin/env bash
# 01-generate-test-video.sh
# Generates a tiny, valid MP4 inside the nestjs-api container using ffmpeg.
# The file is written to /tmp/test-video.mp4 so the upload script can reuse it.

set -euo pipefail

VIDEO_PATH="/tmp/test-video.mp4"
CONTAINER="nestjs-api"

echo "==> Generating test video at ${VIDEO_PATH} inside the ${CONTAINER} container..."

if ! docker compose ps "${CONTAINER}" --format '{{.Status}}' | grep -q 'Up'; then
  echo "ERROR: ${CONTAINER} container is not running. Start it with: docker compose up -d" >&2
  exit 1
fi

docker compose exec "${CONTAINER}" ffmpeg -y \
  -f lavfi -i testsrc=duration=5:size=320x240:rate=30 \
  -pix_fmt yuv420p \
  -c:v libx264 -preset ultrafast \
  "${VIDEO_PATH}"

SIZE=$(docker compose exec "${CONTAINER}" stat -c%s "${VIDEO_PATH}" 2>/dev/null || echo 0)
echo "==> Test video created: ${VIDEO_PATH} (${SIZE} bytes)"
