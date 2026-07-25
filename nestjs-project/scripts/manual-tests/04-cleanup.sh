#!/usr/bin/env bash
# 04-cleanup.sh
# Removes the test artifacts created by the manual test scripts.
#
# Usage:
#   ./04-cleanup.sh         # remove only generated files
#   ./04-cleanup.sh --down  # remove files and stop the Compose environment

set -euo pipefail

VIDEO_PATH="/tmp/test-video.mp4"
CONTAINER="nestjs-api"

echo "==> Cleaning up manual test artifacts"

if docker compose ps "${CONTAINER}" --format '{{.Status}}' | grep -q 'Up'; then
  echo "    Removing ${VIDEO_PATH} from ${CONTAINER} container..."
  docker compose exec "${CONTAINER}" rm -f "${VIDEO_PATH}" || true
else
  echo "    ${CONTAINER} is not running; skipping container file cleanup"
fi

# Remove any local copy in case the file was ever copied to the host.
rm -f "${VIDEO_PATH}"

if [[ "${1:-}" == "--down" ]]; then
  echo "    Stopping Docker Compose environment..."
  docker compose down
fi

echo "==> Cleanup complete"
